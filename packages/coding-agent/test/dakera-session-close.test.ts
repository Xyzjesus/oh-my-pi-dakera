/**
 * Session-level close paths for the Dakera retain cursor:
 * a disposed session must retain the turns after the cursor before its server
 * row ends, and detaching the backend for a moved cwd must leave the
 * transcript alone instead of capturing it under the stale scope.
 */

import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionMemory, type SessionMemoryHost } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { TempDir } from "@oh-my-pi/pi-utils";

const QUIET = {
	"memory.backend": "dakera",
	"dakera.apiUrl": "http://dakera.local",
	"dakera.autoRecall": false,
	"dakera.handoffEnabled": false,
	"dakera.compactColdEpisodic": false,
	// A heartbeat ping would interleave into the request-sequence assertions below.
	"dakera.keepAliveIntervalMs": 0,
};

interface Captured {
	method: string;
	pathname: string;
	body: Record<string, unknown>;
}

const captureRequests = (): Captured[] => {
	const calls: Captured[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch((input, init) => {
			const url = new URL(String(input));
			calls.push({
				method: String(init?.method ?? "GET"),
				pathname: url.pathname,
				body: init?.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, unknown>),
			});
			if (url.pathname === "/v1/sessions/start") {
				return new Response(JSON.stringify({ session: { id: "srv-1" } }), { status: 200 });
			}
			return new Response("{}", { status: 200 });
		}),
	);
	return calls;
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe("DakeraSessionState session close", () => {
	it("a disposed session retains the turns after the cursor before its server row ends", async () => {
		await using kit = new LeanSessionKit("pi-dakera-close-", { keys: ["openai"] });
		const calls = captureRequests();
		const session = await kit.start({ settings: Settings.isolated(QUIET) });

		session.sessionManager.appendMessage({
			role: "user",
			content: "Where is the deploy host?",
			timestamp: Date.now(),
		});
		const model = session.model;
		session.sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "the deploy host is alpha-7" }],
			api: model?.api ?? "openai-completions",
			provider: model?.provider ?? "openai",
			model: model?.id ?? "gpt-4o-mini",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: undefined },
			stopReason: "stop",
			timestamp: Date.now(),
		} as never);

		await session.dispose();

		// A profile/trigger listing GET may interleave; the retain-and-end contract is the store and the row end.
		const lifecycle = calls.filter(
			call =>
				call.pathname.endsWith("/sessions/start") ||
				call.pathname === "/v1/memories/store/batch" ||
				call.pathname === "/v1/sessions/srv-1/end",
		);
		expect(lifecycle.map(call => call.pathname)).toEqual([
			"/v1/sessions/start",
			"/v1/memories/store/batch",
			"/v1/sessions/srv-1/end",
		]);
		const store = lifecycle.find(call => call.pathname === "/v1/memories/store/batch");
		const text = JSON.stringify(store?.body);
		expect(text).toContain("Where is the deploy host?");
		expect(text).toContain("the deploy host is alpha-7");
	});

	it("detaching the backend for a moved cwd leaves the transcript alone", async () => {
		const tempDir = TempDir.createSync("pi-dakera-detach-");
		try {
			const entryOf = (role: "user" | "assistant", text: string) =>
				({ type: "message", message: { role, content: [{ type: "text", text }] } }) as never;
			const entries = [entryOf("user", "the vault key rotates at dawn"), entryOf("assistant", "noted, alpha-7")];
			const settings = Settings.isolated({
				"memory.backend": "dakera",
				"dakera.apiUrl": "http://dakera.local",
				"dakera.handoffEnabled": false,
				"dakera.compactColdEpisodic": false,
				"dakera.keepAliveIntervalMs": 0,
			});
			const fakeSession = {
				sessionId: "sess-1",
				settings,
				sessionManager: {
					getEntries: () => entries,
					getSessionId: () => "sess-1",
					getCwd: () => tempDir.path(),
					appendCustomEntry: () => "e",
				},
				subscribe: () => () => undefined,
				emitNotice: () => undefined,
				proposeHeadRefresh: async () => undefined,
			} as unknown as AgentSession;
			const host = {
				agent: { sessionId: "sess-1" },
				settings,
				modelRegistry: {},
				isDisposed: () => false,
				cwd: () => tempDir.path(),
				memoryBackendSession: () => fakeSession,
				getHindsightSessionState: () => undefined,
				setHindsightSessionState: () => undefined,
				getMnemopiSessionState: () => undefined,
				takeMnemopiSessionState: () => undefined,
				restoreBaseSystemPromptBeforeMemoryPromotion: () => undefined,
				proposeHeadRefresh: async () => undefined,
				replaceMemoryTools: async () => undefined,
				addDisposer: () => undefined,
				emitNotice: () => undefined,
			} as unknown as SessionMemoryHost;
			const memory = new SessionMemory(host, { memoryAgentDir: tempDir.path(), memoryTaskDepth: 0 });

			// A cwd move detaches with retainOutgoing=false: no transcript capture under the stale scope.
			const detachedCalls = captureRequests();
			await memory.applyMemoryBackend({ retainMnemopi: false });
			expect(detachedCalls.filter(call => call.pathname === "/v1/memories/store/batch")).toHaveLength(0);

			// A normal detach retains the outgoing turns once.
			const closingCalls = captureRequests();
			await memory.applyMemoryBackend();
			const stores = closingCalls.filter(call => call.pathname === "/v1/memories/store/batch");
			expect(stores).toHaveLength(1);
			expect(JSON.stringify(stores[0]?.body)).toContain("the vault key rotates at dawn");
		} finally {
			tempDir.removeSync();
		}
	});
});
