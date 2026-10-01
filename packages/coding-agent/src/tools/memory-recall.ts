import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { pluralize, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import type { DakeraRecallOptions } from "../dakera/client";
import { formatCurrentTime, formatMemories } from "../hindsight/content";
import recallDescription from "../prompts/tools/recall.md" with { type: "text" };
import type { ToolSession } from ".";
import { cfgMemoryBackend } from "../memory-backend/settings";
import { hasRecallBackend, logFailure, requireDakera, requireHindsight, requireMnemopi } from "./memory-tool-support";

const memoryRecallSchema = type({
	query: type("string").describe("natural language search query"),
	"memory_type?": type("'semantic' | 'episodic' | 'procedural' | 'working'").describe("narrow to one memory type"),
	"tags?": type("string").array().describe("ANY-match tag filter; only memories carrying at least one match"),
	"since?": type("string").describe("ISO-8601 lower bound on created_at"),
	"until?": type("string").describe("ISO-8601 upper bound on created_at"),
	"min_importance?": type("number").describe("drop memories below this importance (0–1)"),
});

export type MemoryRecallParams = typeof memoryRecallSchema.infer;

export class MemoryRecallTool implements AgentTool<typeof memoryRecallSchema> {
	readonly name = "recall";
	readonly approval = "read" as const;
	readonly label = "Recall";
	get description(): string {
		return prompt.render(recallDescription);
	}
	readonly parameters = memoryRecallSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Search memory for relevant prior context";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): MemoryRecallTool | null {
		return hasRecallBackend(session) ? new MemoryRecallTool(session) : null;
	}

	async execute(_id: string, params: MemoryRecallParams, signal?: AbortSignal): Promise<AgentToolResult> {
		return untilAborted(signal, async () => {
			const found = await this.#recall(params.query, signal, params);
			if (!found)
				return { content: [{ type: "text", text: "No relevant memories found." }], details: {}, useless: true };
			const text = `Found ${found.count} relevant ${pluralize("memory", found.count)} (as of ${formatCurrentTime()} UTC):\n\n${found.formatted}`;
			return { content: [{ type: "text", text }], details: {} };
		});
	}

	/** The backend's matches, formatted; `undefined` when nothing matched. */
	#recall(
		query: string,
		signal: AbortSignal | undefined,
		params: MemoryRecallParams,
	): Promise<{ count: number; formatted: string } | undefined> {
		if (cfgMemoryBackend.get(this.session.settings) === "dakera") {
			const state = requireDakera(this.session);
			return logFailure("recall", { backend: "dakera" }, async () => {
				// Narrowing params win over the configured recall options; absent
				// params keep the configured recall unchanged.
				const overrides: Partial<DakeraRecallOptions> = {};
				if (params.memory_type !== undefined) overrides.memoryType = params.memory_type;
				if (params.tags !== undefined && params.tags.length > 0) overrides.tags = params.tags;
				if (params.since !== undefined) overrides.since = params.since;
				if (params.until !== undefined) overrides.until = params.until;
				if (params.min_importance !== undefined) overrides.minImportance = params.min_importance;
				const { hits, text, renderedCount } = await state.recallFormatted(query, signal, "pull", overrides);
				if (hits.length === 0) return undefined;
				// Count what the block actually renders: the char budget can drop
				// trailing hits, and a header promising memories the model cannot
				// see reads as a tool malfunction.
				return { count: renderedCount, formatted: text };
			});
		}
		if (cfgMemoryBackend.get(this.session.settings) === "mnemopi") {
			const state = requireMnemopi(this.session);
			return logFailure("recall", { backend: "mnemopi", bank: state.config.bank }, async () => {
				const results = await state.recallResultsScoped(query);
				if (results.length === 0) return undefined;
				return { count: results.length, formatted: state.formatScopedRecallWithIds(results) };
			});
		}
		const state = requireHindsight(this.session);
		return logFailure("recall", { bankId: state.bankId }, async () => {
			const response = await state.client.recall(state.bankId, query, {
				budget: state.config.recallBudget,
				maxTokens: state.config.recallMaxTokens,
				types: state.config.recallTypes.length > 0 ? state.config.recallTypes : undefined,
				tags: state.recallTags,
				tagsMatch: state.recallTagsMatch,
			});
			const results = response.results ?? [];
			if (results.length === 0) return undefined;
			return { count: results.length, formatted: formatMemories(results) };
		});
	}
}
