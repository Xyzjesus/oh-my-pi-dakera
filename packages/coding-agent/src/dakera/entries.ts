import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { retentionStart } from "../hindsight/transcript";
import type { SessionEntry, SessionHeader } from "../session/session-entries";
import type { DakeraConfig } from "./config";

/** Custom entry recording the user-turn count a transcript was retained through. */
export const DAKERA_RETAIN_ENTRY_TYPE = "dakera_retain";

export interface DakeraRetainEntryData {
	version: 1;
	/** {@link retainScopeKey} of the target that received the turns. */
	scope: string;
	/** User turns of the live conversation the target holds, counted from {@link conversationStart}. */
	userTurns: number;
}

/** Identity of a retain target: server, account, agent and scope tags. The token is hashed, never stored in the clear. */
export function retainScopeKey(config: DakeraConfig, agentId: string, retainTags?: string[]): string {
	return JSON.stringify([
		"dakera",
		config.apiUrl,
		Bun.hash(config.apiToken ?? "").toString(16),
		agentId,
		retainTags ?? [],
	]);
}

/** Identity of the memories a recall reads: server, account, agent and tag filter. The token is hashed, never stored in the clear. */
export function recallScopeKey(config: DakeraConfig, agentId: string, recallTags?: string[]): string {
	return JSON.stringify([
		"dakera",
		config.apiUrl,
		Bun.hash(config.apiToken ?? "").toString(16),
		agentId,
		recallTags ?? [],
	]);
}

/** First entry of the live conversation: after the `/tan` fork boundary and after the latest `/clear` boundary. */
export function conversationStart(entries: readonly SessionEntry[], header?: SessionHeader | null): number {
	const base = retentionStart(entries, header);
	return Math.max(base, entries.findLastIndex((entry, index) => index >= base && entry.type === "reset_boundary") + 1);
}

/** User turns the newest `dakera_retain` entry of `scope` records since `start`, or `undefined` when the conversation has none. */
export function findRetainedTurns(entries: readonly SessionEntry[], scope: string, start: number): number | undefined {
	for (let index = entries.length - 1; index >= start; index--) {
		const entry = entries[index]!;
		if (entry.type !== "custom" || entry.customType !== DAKERA_RETAIN_ENTRY_TYPE || !isRecord(entry.data)) continue;
		const data = entry.data;
		if (data.version === 1 && data.scope === scope && typeof data.userTurns === "number") return data.userTurns;
	}
	return undefined;
}

/** Custom entry recording the server row that holds a full-session transcript, so a resumed process adopts it without listing the agent. */
export const DAKERA_TRANSCRIPT_ENTRY_TYPE = "dakera_transcript";

export interface DakeraTranscriptEntryData {
	version: 1;
	/** {@link retainScopeKey} of the target that holds the row. */
	scope: string;
	memoryId: string;
}

/** `memoryId` of the newest `dakera_transcript` entry of `scope` since `start`, or `undefined` when the conversation has none. */
export function findTranscriptMemoryId(
	entries: readonly SessionEntry[],
	scope: string,
	start: number,
): string | undefined {
	for (let index = entries.length - 1; index >= start; index--) {
		const entry = entries[index]!;
		if (entry.type !== "custom" || entry.customType !== DAKERA_TRANSCRIPT_ENTRY_TYPE || !isRecord(entry.data))
			continue;
		const data = entry.data;
		if (data.version === 1 && data.scope === scope && typeof data.memoryId === "string") return data.memoryId;
	}
	return undefined;
}

/** Cursor for a transcript that predates the marker: an older build retained it up to the last whole cadence, so only the remainder is still due. */
export function legacyRetainedTurns(userTurns: number, everyNTurns: number): number {
	return everyNTurns > 0 ? userTurns - (userTurns % everyNTurns) : userTurns;
}
