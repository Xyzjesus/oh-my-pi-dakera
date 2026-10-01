/**
 * A resumed process must reuse the recall its transcript already recorded (the
 * same block keeps the provider prompt cache) instead of recalling the server
 * again — and must recall afresh once the record is cleared or the memory
 * scope moved.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { dakeraBackend } from "@oh-my-pi/pi-coding-agent/dakera/backend";
import { DakeraApi } from "@oh-my-pi/pi-coding-agent/dakera/client";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadDakeraConfig, type DakeraConfig } from "@oh-my-pi/pi-coding-agent/dakera/config";
import { recallScopeKey } from "@oh-my-pi/pi-coding-agent/dakera/entries";
import { DakeraSessionState, setDakeraSessionState } from "@oh-my-pi/pi-coding-agent/dakera/state";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { ZERO_USAGE } from "./helpers/agent-session-9";
import { asGlobalFetch } from "./helpers/fetch-mock";

const PROMPT = "Where is the deploy host?";
const DOWN = { status: 503, body: { error: "unavailable" } };
const HIT = {
	memories: [{ memory: { id: "m1", content: "Deploy host is sam@example", memory_type: "semantic" }, score: 0.9 }],
};

interface Captured {
	method: string;
	url: string;
	body: Record<string, unknown>;
}

const requests: Captured[] = [];

/** Reply to every call with `respond(request)` and record the request. */
const serve = (respond: (request: Captured) => unknown): void => {
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((input, init) => {
			const captured: Captured = {
				method: String(init?.method ?? "GET"),
				url: String(input),
				body: (init?.body === undefined ? {} : JSON.parse(String(init.body))) as Record<string, unknown>,
			};
			requests.push(captured);
			const reply = respond(captured) ?? {};
			if (isRecord(reply) && reply.status === 503) {
				return new Response(JSON.stringify(reply.body ?? {}), { status: 503 });
			}
			return new Response(JSON.stringify(reply), { status: 200 });
		}),
	);
};

const recallRequests = (): number => requests.filter(r => r.url.endsWith("/v1/memory/recall")).length;

const SETTINGS = Settings.isolated({
	"dakera.apiUrl": "http://dakera.local",
	// Handoff is off: a first turn makes exactly one recall request.
	"dakera.handoffEnabled": false,
});
const config: DakeraConfig = loadDakeraConfig(SETTINGS);

const dirs: TempDir[] = [];
const liveClients: DakeraApi[] = [];

afterEach(() => {
	for (const client of liveClients.splice(0)) client.dispose();
	vi.restoreAllMocks();
	requests.length = 0;
});

/** One omp process: a session over `sessionManager` with its own Dakera state. */
function startProcess(sessionManager: SessionManager, agentId = "omp"): DakeraSessionState {
	const client = new DakeraApi({ baseUrl: "http://dakera.local", keepAlive: { intervalMs: 0 } });
	liveClients.push(client);
	const session = {
		sessionId: "sess-1",
		settings: SETTINGS,
		sessionManager,
		proposeHeadRefresh: async () => {},
		emitNotice: () => {},
	} as unknown as AgentSession;
	const state = new DakeraSessionState({
		sessionId: sessionManager.getSessionId(),
		client,
		agentId,
		config,
		conflictsPath: path.join(os.tmpdir(), "dakera-recall-resume-test.conflicts.json"),
		session,
	});
	setDakeraSessionState(session, state);
	return state;
}

/** Persists a turn as the session does: the user message, then the reply. */
async function writeTranscript(sessionManager: SessionManager): Promise<string> {
	sessionManager.appendMessage({ role: "user", content: PROMPT, timestamp: Date.now() });
	sessionManager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "alpha-7" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: ZERO_USAGE,
		stopReason: "stop",
		timestamp: Date.now(),
	});
	await sessionManager.flush();
	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile) throw new Error("session was not persisted");
	return sessionFile;
}

const recallEntry = (sessionManager: SessionManager): { data?: unknown } | undefined =>
	sessionManager
		.getBranch()
		.find(
			(entry): entry is SessionEntry & { customType: string; data: unknown } =>
				entry.type === "custom" && entry.customType === "memory_recall",
		);

describe("Dakera recall across a resume", () => {
	beforeEach(() => {
		const dir = TempDir.createSync("dakera-recall-resume-");
		dirs.push(dir);
		serve(request => {
			if (request.method === "GET") return { memories: [] };
			return request.url.endsWith("/v1/memory/recall") ? HIT : {};
		});
	});

	it("reuses the transcript's recorded recall on the next process instead of recalling again", async () => {
		const dir = dirs[0]!;
		const state1 = startProcess(SessionManager.create(dir.path(), dir.join("sessions")));
		const first = await state1.beforeAgentStartPrompt(PROMPT);
		if (!first) throw new Error("no first-turn recall was prepared");
		expect(first.commit()).toBe(true);
		const file = await writeTranscript(state1.session.sessionManager);

		requests.length = 0;
		const state2 = startProcess(await SessionManager.open(file, dir.join("sessions")));
		const second = await state2.beforeAgentStartPrompt("and the staging host?");
		expect(second?.context).toBe(first.context);
		expect(recallRequests()).toBe(0);
		expect(second?.commit()).toBe(true);
		expect(state2.lastRecallQuery).toBe(PROMPT);
	});

	it("records a fresh recall in the transcript under the memory scope", async () => {
		const dir = dirs[0]!;
		const state1 = startProcess(SessionManager.create(dir.path(), dir.join("sessions")));
		const first = await state1.beforeAgentStartPrompt(PROMPT);
		if (!first) throw new Error("no first-turn recall was prepared");
		expect(first.commit()).toBe(true);
		expect(recallEntry(state1.session.sessionManager)?.data).toMatchObject({
			version: 1,
			scope: recallScopeKey(config, "omp"),
			text: first.context,
			memories: [],
			query: PROMPT,
		});
	});

	it("records nothing for a failed first-turn recall", async () => {
		const dir = dirs[0]!;
		serve(request => (request.method === "GET" ? { memories: [] } : DOWN));
		const state1 = startProcess(SessionManager.create(dir.path(), dir.join("sessions")));
		const preparation = await state1.beforeAgentStartPrompt(PROMPT);
		expect(preparation).toBeUndefined();
		expect(recallEntry(state1.session.sessionManager)).toBeUndefined();
	});

	it("recalls afresh after /memory clear", async () => {
		const dir = dirs[0]!;
		const state1 = startProcess(SessionManager.create(dir.path(), dir.join("sessions")));
		const first = await state1.beforeAgentStartPrompt(PROMPT);
		if (!first) throw new Error("no first-turn recall was prepared");
		expect(first.commit()).toBe(true);
		const sessionManager = state1.session.sessionManager;
		const file = await writeTranscript(sessionManager);
		const sessionLike = {
			sessionId: "sess-1",
			settings: SETTINGS,
			sessionManager,
			getCwd: () => dir.path(),
			proposeHeadRefresh: async () => {},
			emitNotice: () => {},
		} as unknown as AgentSession;
		setDakeraSessionState(sessionLike, state1);
		await dakeraBackend.clear(dir.path(), dir.path(), sessionLike);
		await sessionManager.flush();

		requests.length = 0;
		const state2 = startProcess(await SessionManager.open(file, dir.join("sessions")));
		const second = await state2.beforeAgentStartPrompt("and the staging host?");
		expect(second?.commit()).toBe(true);
		expect(recallRequests()).toBe(1);
	});

	it("recalls afresh when the memory scope changed", async () => {
		const dir = dirs[0]!;
		const state1 = startProcess(SessionManager.create(dir.path(), dir.join("sessions")));
		const first = await state1.beforeAgentStartPrompt(PROMPT);
		if (!first) throw new Error("no first-turn recall was prepared");
		expect(first.commit()).toBe(true);
		const file = await writeTranscript(state1.session.sessionManager);

		requests.length = 0;
		const state2 = startProcess(await SessionManager.open(file, dir.join("sessions")), "omp-other");
		const second = await state2.beforeAgentStartPrompt("and the staging host?");
		expect(second?.commit()).toBe(true);
		expect(recallRequests()).toBe(1);
	});
});
