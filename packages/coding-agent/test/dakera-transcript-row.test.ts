import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { DakeraApi } from "@oh-my-pi/pi-coding-agent/dakera/client";
import { loadDakeraConfig } from "@oh-my-pi/pi-coding-agent/dakera/config";
import { retainScopeKey } from "@oh-my-pi/pi-coding-agent/dakera/entries";
import { DakeraSessionState } from "@oh-my-pi/pi-coding-agent/dakera/state";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { asGlobalFetch } from "./helpers/fetch-mock";

interface Captured {
	method: string;
	url: string;
	body: Record<string, unknown>;
}

const requests: Captured[] = [];

/** Reply to every call with `respond(request)` and record the request. */
function serve(respond: (request: Captured) => unknown): void {
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((input, init) => {
			const captured: Captured = {
				method: String(init?.method ?? "GET"),
				url: String(input),
				body: (init?.body === undefined ? {} : JSON.parse(String(init.body))) as Record<string, unknown>,
			};
			requests.push(captured);
			const reply = respond(captured) ?? {};
			if (isRecord(reply) && typeof reply.status === "number") {
				return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status });
			}
			return new Response(JSON.stringify(reply), { status: 200 });
		}),
	);
}

const BASE = {
	"dakera.apiUrl": "http://dakera.local",
	"dakera.retainMode": "full-session",
	"dakera.retainEveryNTurns": 1,
	"dakera.autoRetain": true,
};

const configFor = (overrides: Record<string, unknown> = {}) =>
	loadDakeraConfig(Settings.isolated({ ...BASE, ...overrides }));

const scope = retainScopeKey(configFor(), "omp");

const entryOf = (role: "user" | "assistant", text: string): SessionEntry =>
	({ type: "message", message: { role, content: [{ type: "text", text }] } }) as never;
const turn = (n: number): SessionEntry[] => [entryOf("user", `USER-${n}`), entryOf("assistant", `ASSISTANT-${n}`)];

let entries: SessionEntry[] = [];
let lastNotice: Mock<(...args: unknown[]) => void> | undefined;
let scratch = "";
const liveClients: DakeraApi[] = [];

const stateFor = (): DakeraSessionState => {
	const config = configFor();
	const client = new DakeraApi({
		baseUrl: config.apiUrl ?? "http://dakera.local",
		keepAlive: { intervalMs: 0 },
		retry: { maxRetries: 1 },
	});
	liveClients.push(client);
	return new DakeraSessionState({
		sessionId: "sess-1",
		client,
		agentId: "omp",
		config,
		outboxRoot: path.join(scratch, "outbox"),
		conflictsPath: path.join(scratch, "conflicts.json"),
		session: {
			sessionManager: {
				getEntries: () => entries,
				getBranch: () => entries,
				getSessionId: () => "sess-1",
				appendCustomEntry: (customType: string, data?: unknown) => {
					entries.push({ type: "custom", customType, data } as SessionEntry);
					return `entry-${entries.length}`;
				},
			},
			emitNotice: (lastNotice = vi.fn()),
			proposeHeadRefresh: async () => {},
		} as unknown as AgentSession,
	});
};

const storeRequests = (): Captured[] => requests.filter(r => r.url.endsWith("/v1/memories/store/batch"));
const transcriptEntries = (): Array<{ customType?: string; data?: Record<string, unknown> }> =>
	entries.filter(
		(entry): entry is { type: "custom"; customType?: string; data?: Record<string, unknown> } & SessionEntry =>
			entry.type === "custom" && entry.customType === "dakera_transcript",
	);

beforeEach(() => {
	scratch = mkdtempSync(path.join(os.tmpdir(), "dakera-transcript-row-test-"));
});

afterEach(() => {
	for (const client of liveClients.splice(0)) client.dispose();
	vi.restoreAllMocks();
	requests.length = 0;
	entries = [];
	lastNotice = undefined;
	rmSync(scratch, { recursive: true, force: true });
});

describe("DakeraSessionState transcript row record", () => {
	it("a resumed process adopts the recorded row without listing", async () => {
		serve(request => {
			if (request.url.endsWith("/v1/memories/store/batch")) return { stored: [{ id: "row-1" }] };
			if (request.method === "PUT") return {};
			return {};
		});
		entries = turn(1);
		const state1 = stateFor();
		await state1.maybeRetainOnAgentEnd();

		expect(storeRequests()).toHaveLength(1);
		expect(transcriptEntries()).toHaveLength(1);
		expect(transcriptEntries()[0]?.data).toEqual({ version: 1, scope, memoryId: "row-1" });

		requests.length = 0;
		entries.push(...turn(2));
		const state2 = stateFor();
		await state2.maybeRetainOnAgentEnd();

		const puts = requests.filter(r => r.method === "PUT");
		expect(puts).toHaveLength(1);
		expect(puts[0]?.url).toBe("http://dakera.local/v1/memory/update/row-1?agent_id=omp");
		const content = String(puts[0]?.body.content ?? "");
		expect(content).toContain("USER-1");
		expect(content).toContain("USER-2");
		expect(requests.filter(r => r.method === "GET" && r.url.includes("/memories"))).toHaveLength(0);
		expect(transcriptEntries()).toHaveLength(1);
	});

	it("a recorded row deleted upstream is stored again", async () => {
		let deleted = false;
		serve(request => {
			if (request.url.endsWith("/v1/memories/store/batch")) {
				return { stored: [{ id: deleted ? "row-2" : "row-1" }] };
			}
			if (request.method === "PUT") {
				return deleted ? { status: 404, body: { error: "not found" } } : {};
			}
			if (request.method === "GET" && request.url.includes("/memories")) return { memories: [] };
			return {};
		});
		entries = turn(1);
		await stateFor().maybeRetainOnAgentEnd();

		expect(transcriptEntries()).toHaveLength(1);
		requests.length = 0;
		deleted = true;
		entries.push(...turn(2));
		await stateFor().maybeRetainOnAgentEnd();

		const rowRequests = requests.filter(
			r =>
				r.method === "PUT" ||
				(r.method === "GET" && r.url.includes("/memories")) ||
				r.url.endsWith("/v1/memories/store/batch"),
		);
		expect(rowRequests.map(r => r.method)).toEqual(["PUT", "GET", "POST"]);
		expect(rowRequests[0]?.url).toContain("/v1/memory/update/row-1");
		expect(rowRequests[1]?.url).toContain("/v1/agents/omp/memories");
		expect(rowRequests[2]?.url).toContain("/v1/memories/store/batch");
		expect(transcriptEntries()).toHaveLength(2);
		expect(transcriptEntries().at(-1)?.data?.memoryId).toBe("row-2");
	});

	it("a forced republish lists instead of trusting the record", async () => {
		serve(request =>
			request.method === "GET" && request.url.includes("/memories")
				? { memories: [] }
				: request.url.endsWith("/v1/memories/store/batch")
					? { stored: [{ id: "row-2" }] }
					: {},
		);
		entries = turn(1);
		await stateFor().maybeRetainOnAgentEnd();

		expect(transcriptEntries()).toHaveLength(1);
		requests.length = 0;
		entries.push(...turn(2));
		await stateFor().forceRetainCurrentSession();

		expect(requests.filter(r => r.method === "GET" && r.url.includes("/memories"))).toHaveLength(1);
		expect(storeRequests()).toHaveLength(1);
		expect(requests.filter(r => r.method === "PUT")).toHaveLength(0);
		expect(transcriptEntries()).toHaveLength(2);
		expect(transcriptEntries().at(-1)?.data?.memoryId).toBe("row-2");
	});

	it("a rate-limited update does not fork a second row", async () => {
		serve(request => {
			if (request.url.endsWith("/v1/memories/store/batch")) return { stored: [{ id: "row-1" }] };
			if (request.method === "PUT") return { status: 429, body: {} };
			return {};
		});
		entries = turn(1);
		await stateFor().maybeRetainOnAgentEnd();

		requests.length = 0;
		entries.push(...turn(2));
		const state2 = stateFor();
		await state2.maybeRetainOnAgentEnd();

		expect(requests.filter(r => r.method === "PUT")).toHaveLength(1);
		expect(requests.filter(r => r.method === "GET" && r.url.includes("/memories"))).toHaveLength(0);
		expect(storeRequests()).toHaveLength(0);
		expect(lastNotice).toHaveBeenCalled();
		const [level, text] = lastNotice?.mock.calls.at(-1) ?? [];
		expect(level).toBe("warning");
		expect(String(text)).toContain("Memory retention failed");
	});
});
