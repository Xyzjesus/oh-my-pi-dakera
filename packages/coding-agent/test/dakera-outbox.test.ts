import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { DakeraApi } from "@oh-my-pi/pi-coding-agent/dakera/client";
import { loadDakeraConfig } from "@oh-my-pi/pi-coding-agent/dakera/config";
import { retainScopeKey } from "@oh-my-pi/pi-coding-agent/dakera/entries";
import { DakeraOutbox } from "@oh-my-pi/pi-coding-agent/dakera/outbox";
import { type DakeraRetainItem, DakeraSessionState } from "@oh-my-pi/pi-coding-agent/dakera/state";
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

/** Clients created by a test, disposed when it ends (each owns a keep-alive timer). */
const liveClients: DakeraApi[] = [];

const item = (content: string): DakeraRetainItem => ({ content });

const config = loadDakeraConfig(
	Settings.isolated({ "dakera.apiUrl": "http://dakera.local", "dakera.retainEveryNTurns": 1 }),
);

const scope = retainScopeKey(loadDakeraConfig(Settings.isolated({ "dakera.apiUrl": "http://dakera.local" })), "omp");

const queue = (root: string, maxEvents?: number) => new DakeraOutbox({ root, scope, apiToken: null, maxEvents });

const CALL = { sessionId: "sess-1", toolCallId: "call-1" };

let failing = true;

/** `emitNotice` of the newest state a test built, for notice assertions. */
let lastNotice: Mock<(...args: unknown[]) => void> | undefined;

const stateFor = (root: string, entries: () => SessionEntry[] = (): SessionEntry[] => []): DakeraSessionState => {
	const client = new DakeraApi({ baseUrl: "http://dakera.local", keepAlive: { intervalMs: 0 } });
	liveClients.push(client);
	return new DakeraSessionState({
		sessionId: "sess-1",
		client,
		agentId: "omp",
		config,
		outboxRoot: root,
		conflictsPath: path.join(os.tmpdir(), "dakera-outbox-test-defaults.conflicts.json"),
		session: {
			sessionManager: {
				getEntries: entries,
				getSessionId: () => "sess-1",
				appendCustomEntry: () => "e",
			},
			emitNotice: (lastNotice = vi.fn()),
			proposeHeadRefresh: async () => {},
		} as unknown as AgentSession,
	});
};

const storeRequests = (): Captured[] => requests.filter(r => r.url.endsWith("/v1/memories/store/batch"));

const eventNames = (dir: string): string[] => readdirSync(dir).filter(name => name.endsWith(".json"));

/** One answered user turn, so the auto-retain cadence has something to publish. */
const completedTurn = (): SessionEntry[] =>
	[
		{ type: "message", message: { role: "user", content: [{ type: "text", text: "the question" }] } },
		{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "the completed answer" }] } },
	] as unknown as SessionEntry[];

describe("DakeraOutbox", () => {
	let dir: string;

	beforeEach(() => {
		failing = true;
		requests.length = 0;
		dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "dakera-outbox-test-")));
		serve(request =>
			request.url.endsWith("/v1/memories/store/batch") && failing
				? { status: 503, body: {} }
				: { stored: [{ id: "w1" }] },
		);
	});

	afterEach(() => {
		for (const client of liveClients.splice(0)) client.dispose();
		vi.restoreAllMocks();
		rmSync(dir, { recursive: true, force: true });
	});

	it("queues the batch on disk when the server cannot be reached and delivers it on the next drain", async () => {
		const state = stateFor(dir);
		const outcome = await state.retainOrQueue(
			[item("Deploy on Friday"), item("Staging host is staging.example")],
			CALL,
		);

		expect(outcome).toEqual({ stored: 0, queued: 2, pending: 1 });
		expect(eventNames(queue(dir).dir)).toHaveLength(1);
		const notice = String(lastNotice?.mock.calls.at(-1)?.[1] ?? "");
		expect(notice).toContain("queued for retry");

		failing = false;
		const report = await state.drainOutbox();
		expect(report).toEqual({ busy: false, delivered: 1, quarantined: 0, kept: 0 });
		expect(eventNames(queue(dir).dir)).toHaveLength(0);
		const last = storeRequests().at(-1);
		const contents = ((last?.body.memories as Array<{ content: string }>) ?? []).map(memory => memory.content);
		expect(contents).toEqual(["Deploy on Friday", "Staging host is staging.example"]);
	});

	it("keeps the event when the server is still down and stops at the first retryable failure", async () => {
		const state = stateFor(dir);
		await state.retainOrQueue([item("Deploy on Friday")], CALL);

		const report = await state.drainOutbox();
		expect(report.kept).toBe(1);
		expect(typeof report.error).toBe("string");
		expect(eventNames(queue(dir).dir)).toHaveLength(1);
	});

	it("quarantines an event the server rejects instead of retrying it forever", async () => {
		const box = queue(dir);
		await box.enqueue(CALL, [item("Deploy on Friday")]);
		serve(request =>
			request.url.endsWith("/v1/memories/store/batch")
				? { status: 422, body: { error: "INVALID_REQUEST" } }
				: { stored: [{ id: "w1" }] },
		);
		const state = stateFor(dir);

		const report = await state.drainOutbox();

		expect(report.quarantined).toBe(1);
		expect(readdirSync(box.quarantineDir)).toHaveLength(1);
		const notice = String(lastNotice?.mock.calls.at(-1)?.[1] ?? "");
		expect(notice).toContain("parked in");
	});

	it("does not queue a batch the server rejected outright", async () => {
		failing = false;
		serve(request =>
			request.url.endsWith("/v1/memories/store/batch")
				? { status: 422, body: { error: "INVALID_REQUEST" } }
				: { stored: [{ id: "w1" }] },
		);
		const state = stateFor(dir);

		await expect(state.retainOrQueue([item("Deploy on Friday")], CALL)).rejects.toThrow("failed:");
		expect(await queue(dir).pending()).toBe(0);
		expect(lastNotice).not.toHaveBeenCalled();
	});

	it("fails the write when the outbox is full", async () => {
		const full = queue(dir, 1);
		await full.enqueue(CALL, [item("one")]);
		await expect(full.enqueue({ sessionId: "sess-1", toolCallId: "call-2" }, [item("two")])).rejects.toThrow(
			"Dakera outbox full (1 undelivered memories); memory NOT queued.",
		);
	});

	it("expires an event older than the TTL into quarantine", async () => {
		const box = queue(dir);
		await box.enqueue(CALL, [item("stale")]);
		const stale = path.join(box.dir, eventNames(box.dir)[0] ?? "");
		const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
		utimesSync(stale, eightDaysAgo, eightDaysAgo);
		const deliver = vi.fn();

		const report = await box.drain(deliver);

		expect(report.quarantined).toBe(1);
		expect(deliver).not.toHaveBeenCalled();
	});

	it("publishes nothing new for a retried identical tool call", async () => {
		const box = queue(dir);
		expect(await box.enqueue(CALL, [item("same")])).toBe(1);
		expect(await box.enqueue(CALL, [item("same")])).toBe(0);
		expect(await box.pending()).toBe(1);
	});

	it("drains the outbox after a successful automatic transcript retain", async () => {
		await queue(dir).enqueue(CALL, [item("Deploy on Friday")]);
		failing = false;
		const entries = completedTurn();
		const state = stateFor(dir, () => entries);

		await state.maybeRetainOnAgentEnd();

		expect(storeRequests()).toHaveLength(2);
		expect(await queue(dir).pending()).toBe(0);
	});

	it("park writes one quarantined event and is idempotent", async () => {
		const box = queue(dir);
		const call = { sessionId: "s", toolCallId: "transcript-refused" };
		expect(await box.park(call, [item("USER-2")], "transcript refused: 422")).toBe(true);
		const files = readdirSync(box.quarantineDir);
		expect(files).toHaveLength(1);
		const event = (await Bun.file(path.join(box.quarantineDir, files[0] ?? "")).json()) as {
			note?: string;
			items?: Array<{ content: string }>;
		};
		expect(event.note).toBe("transcript refused: 422");
		expect(event.items?.[0]?.content).toBe("USER-2");
		expect(await box.park(call, [item("USER-2")], "transcript refused: 422")).toBe(false);
		expect(readdirSync(box.quarantineDir)).toHaveLength(1);
	});

	it("a parked event is never delivered and is reviewed for 30 days", async () => {
		const box = queue(dir);
		await box.park({ sessionId: "s", toolCallId: "transcript-refused" }, [item("USER-2")], "transcript refused: 422");
		const file = path.join(box.quarantineDir, readdirSync(box.quarantineDir)[0] ?? "");
		const deliver = vi.fn(async () => "accepted" as const);

		const report = await box.drain(deliver);
		expect(report.delivered).toBe(0);
		expect(deliver).not.toHaveBeenCalled();
		expect(readdirSync(box.quarantineDir)).toHaveLength(1);

		const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
		utimesSync(file, old, old);
		await box.drain(deliver);
		expect(readdirSync(box.quarantineDir)).toHaveLength(0);
	});
});
