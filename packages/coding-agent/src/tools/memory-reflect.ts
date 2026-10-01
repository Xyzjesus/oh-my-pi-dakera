import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { prompt, untilAborted } from "@oh-my-pi/pi-utils";
import { runDakeraReflect } from "../dakera/reflect";
import { ensureBankExists } from "../hindsight/bank";
import reflectDescription from "../prompts/tools/reflect.md" with { type: "text" };
import type { ToolSession } from ".";
import { cfgMemoryBackend } from "../memory-backend/settings";
import { hasRecallBackend, logFailure, requireDakera, requireHindsight, requireMnemopi } from "./memory-tool-support";

const memoryReflectSchema = type({
	query: type("string").describe("question to answer"),
	"context?": type("string").describe("optional context"),
});

export type MemoryReflectParams = typeof memoryReflectSchema.infer;

const NOTHING_FOUND = "No relevant information found to reflect on.";

export class MemoryReflectTool implements AgentTool<typeof memoryReflectSchema> {
	readonly name = "reflect";
	readonly approval = "read" as const;
	readonly label = "Reflect";
	get description(): string {
		return prompt.render(reflectDescription);
	}
	readonly parameters = memoryReflectSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Synthesize an answer from long-term memory";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): MemoryReflectTool | null {
		return hasRecallBackend(session) ? new MemoryReflectTool(session) : null;
	}

	async execute(_id: string, params: MemoryReflectParams, signal?: AbortSignal): Promise<AgentToolResult> {
		return untilAborted(signal, async () => {
			const text = await this.#reflect(params, signal);
			return { content: [{ type: "text", text }], details: {} };
		});
	}

	#reflect({ query, context }: MemoryReflectParams, signal: AbortSignal | undefined): Promise<string> {
		if (cfgMemoryBackend.get(this.session.settings) === "dakera") {
			const state = requireDakera(this.session);
			return logFailure("reflect", { backend: "dakera" }, async () => {
				const modelRegistry = this.session.modelRegistry;
				if (!modelRegistry) {
					throw new Error("Dakera reflect has no model registry for this session.");
				}
				const extra = context?.trim();
				// Dakera synthesizes nothing server-side, so the answer is composed
				// here from the recalled memories (see dakera/reflect.ts).
				const hits = await state.recallHits(
					extra ? `${query.trim()}\n\nAdditional context:\n${extra}` : query,
					signal,
				);
				return runDakeraReflect({
					config: state.config,
					hits,
					settings: this.session.settings,
					modelRegistry,
					sessionId: state.sessionId,
					query,
					context,
					signal,
				});
			});
		}
		if (cfgMemoryBackend.get(this.session.settings) === "mnemopi") {
			const state = requireMnemopi(this.session);
			return logFailure("reflect", { backend: "mnemopi", bank: state.config.bank }, async () => {
				const extra = context?.trim();
				const results = await state.recallResultsScoped(
					extra ? `${query.trim()}\n\nAdditional context:\n${extra}` : query,
				);
				if (results.length === 0) return NOTHING_FOUND;
				return `Based on recalled memories:\n\n${await state.formatContextScoped(results)}`;
			});
		}
		const state = requireHindsight(this.session);
		return logFailure("reflect", { bankId: state.bankId }, async () => {
			await ensureBankExists(state.client, state.bankId, state.config, state.banksSet);
			const response = await state.client.reflect(state.bankId, query, {
				context,
				budget: state.config.recallBudget,
				tags: state.recallTags,
				tagsMatch: state.recallTagsMatch,
			});
			return response.text?.trim() || NOTHING_FOUND;
		});
	}
}
