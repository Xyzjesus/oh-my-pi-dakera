import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { DakeraApi } from "@oh-my-pi/pi-coding-agent/dakera/client";
import { loadDakeraConfig } from "@oh-my-pi/pi-coding-agent/dakera/config";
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

const entryOf = (role: "user" | "assistant", text: string): SessionEntry =>
	({ type: "message", message: { role, content: [{ type: "text", text }] } }) as never;
const turn = (n: number): SessionEntry[] => [entryOf("user", `USER-${n}`), entryOf("assistant", `ASSISTANT-${n}`)];
const turns = (n: number): SessionEntry[] => Array.from({ length: n }, (_, i) => turn(i + 1)).flat();

let entries: SessionEntry[] = [];
const appendedEntries: Array<{ type: string; customType?: string; data?: unknown }> = [];
let lastNotice: Mock<(...args: unknown[]) => void> | undefined;
let scratch = "";
const liveClients: DakeraApi[] = [];

const stateFor = (overrides: Record<string, unknown> = {}): DakeraSessionState => {
	const config = loadDakeraConfig(
		Settings.isolated({
			"dakera.apiUrl": "http://dakera.local",
			"dakera.autoRetain": true,
			...overrides,
		}),
	);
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
					appendedEntries.push({ type: "custom", customType, data });
					return `entry-${appendedEntries.length}`;
				},
			},
			emitNotice: (lastNotice = vi.fn()),
			proposeHeadRefresh: async () => {},
		} as unknown as AgentSession,
	});
};

const storeRequests = (): Captured[] => requests.filter(r => r.url.endsWith("/v1/memories/store/batch"));
const quarantineDir = (): string => path.join(scratch, "outbox", "quarantine");
const quarantineFiles = (): string[] => readdirSync(quarantineDir());
const markerData = (): Record<string, unknown> | undefined => {
	const entry = appendedEntries.filter(e => e.customType === "dakera_retain").at(-1);
	return isRecord(entry?.data) ? entry.data : undefined;
};
const noticeTexts = (): string[] => (lastNotice?.mock.calls ?? []).map(call => String(call[1] ?? ""));

/** Refuse a store whose body contains `pattern` with `status`; every other store succeeds. */
function refusingServer(pattern: string, status: number): void {
	serve(request => {
		if (request.url.endsWith("/v1/memories/store/batch")) {
			return JSON.stringify(request.body).includes(pattern)
				? { status, body: { error: "refused" } }
				: { stored: [{ id: "t1", content: "x" }] };
		}
		if (request.method === "GET") return { memories: [] };
		return {};
	});
}

beforeEach(() => {
	scratch = mkdtempSync(path.join(os.tmpdir(), "dakera-refused-window-test-"));
});

afterEach(() => {
	for (const client of liveClients.splice(0)) client.dispose();
	vi.restoreAllMocks();
	requests.length = 0;
	appendedEntries.length = 0;
	entries = [];
	lastNotice = undefined;
	rmSync(scratch, { recursive: true, force: true });
});

describe("DakeraSessionState refused transcript windows", () => {
	const LAST_TURN = { "dakera.retainMode": "last-turn" };

	it("a refused single turn is parked and the next turn still lands", async () => {
		refusingServer("USER-1", 422);
		entries = turn(1);
		const state = stateFor({ ...LAST_TURN, "dakera.retainEveryNTurns": 1 });
		await state.maybeRetainOnAgentEnd();

		expect(storeRequests()).toHaveLength(1);
		const files = quarantineFiles();
		expect(files).toHaveLength(1);
		const event = (await Bun.file(path.join(quarantineDir(), files[0] ?? "")).json()) as {
			note?: string;
			items?: Array<{ content: string }>;
		};
		expect(event.items?.[0]?.content).toContain("USER-1");
		expect(event.note).toContain("422");
		expect(lastNotice).toHaveBeenCalledWith(
			"warning",
			expect.stringContaining("Dakera refused 1 turn (HTTP 422)"),
			"Dakera",
		);
		expect(markerData()?.userTurns).toBe(1);

		entries = [...turn(1), ...turn(2)];
		await state.maybeRetainOnAgentEnd();
		expect(storeRequests()).toHaveLength(2);
		const second = JSON.stringify(storeRequests()[1]?.body ?? {});
		expect(second).toContain("USER-2");
		expect(second).not.toContain("USER-1");
		expect(markerData()?.userTurns).toBe(2);

		await state.retainRemainingTurns();
		expect(storeRequests()).toHaveLength(2);
	});

	it("a multi-turn window is stored turn by turn and only the refused turn is parked", async () => {
		refusingServer("USER-2", 422);
		entries = turns(3);
		const state = stateFor({ ...LAST_TURN, "dakera.retainEveryNTurns": 3 });
		await state.maybeRetainOnAgentEnd();

		expect(storeRequests()).toHaveLength(4);
		const files = quarantineFiles();
		expect(files).toHaveLength(1);
		const eventText = await Bun.file(path.join(quarantineDir(), files[0] ?? "")).text();
		expect(eventText).toContain("USER-2");
		expect(eventText).not.toContain("USER-1");
		expect(eventText).not.toContain("USER-3");
		expect(noticeTexts().some(text => text.includes("Dakera refused 1 turn"))).toBe(true);
		expect(markerData()?.userTurns).toBe(3);

		await state.retainRemainingTurns();
		expect(storeRequests()).toHaveLength(4);
	});

	it("close resends the window a failed retain left behind", async () => {
		let healthy = false;
		serve(request =>
			request.url.endsWith("/v1/memories/store/batch") && !healthy
				? { status: 503, body: {} }
				: { stored: [{ id: "t1", content: "x" }] },
		);
		entries = turns(3);
		const state = stateFor({ ...LAST_TURN, "dakera.retainEveryNTurns": 3 });
		await state.maybeRetainOnAgentEnd();

		expect(storeRequests()).toHaveLength(1);
		expect(markerData()).toBeUndefined();
		expect(noticeTexts().some(text => text.includes("Memory retention failed"))).toBe(true);

		await state.retainRemainingTurns();
		expect(storeRequests()).toHaveLength(2);

		healthy = true;
		await state.retainRemainingTurns();
		expect(storeRequests()).toHaveLength(3);
		expect(markerData()?.userTurns).toBe(3);
	});

	it("a 404 is an endpoint problem, not a refused window", async () => {
		serve(request =>
			request.url.endsWith("/v1/memories/store/batch")
				? { status: 404, body: { error: "not found" } }
				: { stored: [{ id: "t1" }] },
		);
		entries = turns(3);
		const state = stateFor({ ...LAST_TURN, "dakera.retainEveryNTurns": 3 });
		await state.maybeRetainOnAgentEnd();

		expect(storeRequests()).toHaveLength(1);
		expect(existsSync(quarantineDir())).toBe(false);
		expect(markerData()).toBeUndefined();
		expect(noticeTexts().some(text => text.includes("Memory retention failed"))).toBe(true);

		await state.maybeRetainOnAgentEnd();
		expect(storeRequests()).toHaveLength(2);
	});

	it("a refused full-session transcript is parked once and keeps failing", async () => {
		serve(request =>
			request.url.endsWith("/v1/memories/store/batch")
				? { status: 422, body: { error: "refused" } }
				: request.method === "GET"
					? { memories: [] }
					: {},
		);
		entries = turn(1);
		const state = stateFor({
			"dakera.retainMode": "full-session",
			"dakera.retainEveryNTurns": 1,
		});
		await state.maybeRetainOnAgentEnd();

		expect(storeRequests()).toHaveLength(1);
		expect(quarantineFiles()).toHaveLength(1);
		expect(await Bun.file(path.join(quarantineDir(), quarantineFiles()[0] ?? "")).text()).toContain("USER-1");
		expect(noticeTexts().some(text => text.includes("Dakera refused the session transcript (HTTP 422)"))).toBe(true);
		expect(markerData()).toBeUndefined();

		lastNotice?.mockClear();
		entries = [...turn(1), ...turn(2)];
		await state.maybeRetainOnAgentEnd();
		expect(storeRequests()).toHaveLength(2);
		expect(quarantineFiles()).toHaveLength(1);
		expect(noticeTexts().some(text => text.includes("Memory retention failed"))).toBe(true);
		expect(markerData()).toBeUndefined();
	});
});
