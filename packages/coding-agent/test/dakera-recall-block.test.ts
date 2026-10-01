/**
 * The Dakera recall block must survive base-prompt rebuilds as the trailing
 * system-prompt block (matching first-turn promotion) instead of being inlined
 * into the memory instructions.
 */

import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getDakeraSessionState } from "@oh-my-pi/pi-coding-agent/dakera/state";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const QUIET = {
	"memory.backend": "dakera",
	"dakera.apiUrl": "http://dakera.local",
	"dakera.autoRecall": false,
	"dakera.handoffEnabled": false,
	"dakera.compactColdEpisodic": false,
	"dakera.keepAliveIntervalMs": 0,
};

const BLOCK = "<memories>\nRECALLED_FACT_42\n</memories>";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("dakera recall block placement", () => {
	it("keeps the recall block as the last system-prompt element across base-prompt rebuilds", async () => {
		await using kit = new LeanSessionKit("pi-dakera-recall-block-", { keys: ["openai"] });
		const session = await kit.start({ settings: Settings.isolated(QUIET) });
		const before = [...session.systemPrompt];

		const state = getDakeraSessionState(session);
		if (!state) throw new Error("expected the dakera session state after startup");
		state.lastRecallSnippet = BLOCK;
		await session.proposeHeadRefresh();
		expect(session.systemPrompt).toEqual([...before, BLOCK]);

		state.lastRecallSnippet = undefined;
		await session.proposeHeadRefresh();
		expect(session.systemPrompt).toEqual(before);
	});

	it("appends the recall block after a custom system-prompt function's blocks", async () => {
		await using kit = new LeanSessionKit("pi-dakera-recall-block-custom-", { keys: ["openai"] });
		const session = await kit.start({
			settings: Settings.isolated(QUIET),
			systemPrompt: blocks => [...blocks, "CUSTOM-TAIL"],
		});

		const state = getDakeraSessionState(session);
		if (!state) throw new Error("expected the dakera session state after startup");
		state.lastRecallSnippet = BLOCK;
		await session.proposeHeadRefresh();
		const blocks = session.systemPrompt;
		expect(blocks.slice(-2)).toEqual(["CUSTOM-TAIL", BLOCK]);
	});
});
