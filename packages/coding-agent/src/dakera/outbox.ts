/**
 * Durable queue for explicit Dakera retains (`retain`/`learn`): one file per tool
 * call under `<outboxRoot>/<scope hash>/`. The server refusing to answer is not a
 * lost memory — the batch is parked on disk and a later drain sends it, so a
 * model's "queued for retry" is the truth about what happened.
 *
 * Conventions mirror `hindsight/outbox.ts` (R10 keeps them separate modules): a
 * per-destination queue lock serializes capacity checks and publication, a
 * per-destination drain lease (released by the OS when its process exits) lets
 * exactly one holder send and delete events, and refused, malformed, and expired
 * events go to quarantine instead of being retried forever.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, sanitizeText, tryAcquireFileLock, withFileLock } from "@oh-my-pi/pi-utils";
import { redactMemorySecrets } from "../memory-backend/redact";
import { syncDirectory, writeFileAtomically } from "../utils/atomic-file";
import { DakeraError } from "./client";
import type { DakeraRetainItem } from "./state";

const QUARANTINE_DIR = "quarantine";
/** Undelivered events older than this are quarantined, so a destination nothing drains anymore cannot keep them forever. */
const EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Quarantined events stay this long for manual review. */
const QUARANTINE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Undelivered events per destination; past it an enqueue fails instead of evicting. */
const DEFAULT_MAX_EVENTS = 1000;
const EVENT_FILE = /^omp-retain-[a-f0-9]{32}\.json$/;

/** Statuses that refuse the request body itself; every other failure is retried. */
export const REJECTED_PAYLOAD_STATUSES: ReadonlySet<number> = new Set([400, 404, 410, 413, 422]);

/** A store the server refused for good (its request body is the problem): never retried. */
export function isRejectedWrite(error: unknown): boolean {
	return error instanceof DakeraError && REJECTED_PAYLOAD_STATUSES.has(error.statusCode ?? 0);
}

/** Statuses that refuse the request's content; 404/410 are left out because they describe the endpoint, not the payload. */
const CONTENT_REFUSED_STATUSES: ReadonlySet<number> = new Set([400, 413, 422]);

/** The server read a transcript write and refused its content for good — resending it cannot succeed. */
export function isContentRefusal(error: unknown): boolean {
	return error instanceof DakeraError && CONTENT_REFUSED_STATUSES.has(error.statusCode ?? 0);
}

export interface DakeraOutboxOptions {
	/** Root holding one directory per destination. */
	root: string;
	/** `retainScopeKey` of the destination; only its hash reaches the directory name. */
	scope: string;
	/** Removed from everything stored at rest. */
	apiToken: string | null;
	/** Undelivered events per destination; past it an enqueue fails instead of evicting. Default 1000. */
	maxEvents?: number;
}

export interface DakeraOutboxEvent {
	version: 1;
	id: string;
	scope: string;
	sessionId: string;
	timestamp: string;
	items: DakeraRetainItem[];
	/** Why the event was parked without a delivery attempt. */
	note?: string;
}

export type DakeraDelivery = "accepted" | "rejected" | { error: string };

export interface DakeraDrainReport {
	/** Another drain holds this destination; nothing was sent. */
	busy: boolean;
	delivered: number;
	/** Events the server rejected, malformed events and events past their TTL. */
	quarantined: number;
	/** Events left on disk. */
	kept: number;
	/** Set when a retryable failure stopped delivery. */
	error?: string;
}

interface Pending {
	file: string;
	event: DakeraOutboxEvent;
	published: number;
}

/**
 * Per destination directory, this process's drain in flight; it settles without
 * throwing. A second drain of the same destination defers as `busy: true`.
 */
const deliveries = new Map<string, Promise<void>>();

function eventFile(id: string): string {
	return `${id}.json`;
}

async function eventFiles(dir: string): Promise<string[]> {
	return (await fs.readdir(dir)).filter(name => EVENT_FILE.test(name));
}

/** The pending event, or `undefined` when it is malformed or past its TTL. */
async function readEvent(file: string, now: number): Promise<Pending | undefined> {
	const published = (await fs.stat(file)).mtimeMs;
	if (published < now - EVENT_TTL_MS) return undefined;
	try {
		const event = JSON.parse(await Bun.file(file).text()) as DakeraOutboxEvent;
		const valid =
			event.version === 1 &&
			eventFile(event.id) === path.basename(file) &&
			typeof event.scope === "string" &&
			typeof event.sessionId === "string" &&
			Number.isFinite(Date.parse(event.timestamp)) &&
			Array.isArray(event.items) &&
			event.items.length > 0 &&
			event.items.every(item => item !== null && typeof item === "object" && typeof item.content === "string");
		return valid ? { file, event, published } : undefined;
	} catch {
		return undefined;
	}
}

/** Publication order: enqueue time (mtime) first, file name breaking the ties left. */
function byPublication(a: Pending, b: Pending): number {
	return a.published - b.published || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
}

/** Credential-free: only the scope hash reaches the directory name. */
function scopeKey(scope: string): string {
	return new Bun.CryptoHasher("sha256").update(scope).digest("hex").slice(0, 16);
}

/** Durable queue of explicit Dakera retains: one file per tool call, delivered by a later drain. */
export class DakeraOutbox {
	readonly #root: string;
	readonly #dir: string;
	readonly #scope: string;
	readonly #apiToken: string | null;
	readonly #maxEvents: number;

	constructor(options: DakeraOutboxOptions) {
		this.#root = options.root;
		this.#dir = path.join(options.root, scopeKey(options.scope));
		this.#scope = options.scope;
		this.#apiToken = options.apiToken;
		this.#maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
	}

	get dir(): string {
		return this.#dir;
	}

	/** Where refused, malformed, and expired events go for review. */
	get quarantineDir(): string {
		return path.join(this.#root, QUARANTINE_DIR);
	}

	#prepare(
		call: { sessionId: string; toolCallId: string },
		items: readonly DakeraRetainItem[],
		note?: string,
	): { id: string; event: DakeraOutboxEvent } {
		if (!call.sessionId || !call.toolCallId) throw new Error("Dakera retain requires a session and tool call id.");
		const cleaned = items.map(item => this.#cleanItem(item));
		const identity = JSON.stringify([call.sessionId, call.toolCallId, cleaned]);
		const id = `omp-retain-${new Bun.CryptoHasher("sha256").update(identity).digest("hex").slice(0, 32)}`;
		const event: DakeraOutboxEvent = {
			version: 1,
			id,
			scope: this.#scope,
			sessionId: this.#clean(call.sessionId),
			timestamp: new Date().toISOString(),
			items: cleaned,
			...(note === undefined ? {} : { note: this.#clean(note) }),
		};
		return { id, event };
	}

	/**
	 * Persists one tool call's items, all or none, before resolving. Returns how
	 * many events are new: a retried identical call has the same id and publishes
	 * nothing again.
	 */
	async enqueue(call: { sessionId: string; toolCallId: string }, items: readonly DakeraRetainItem[]): Promise<number> {
		const { id, event } = this.#prepare(call, items);
		await fs.mkdir(this.#dir, { recursive: true, mode: 0o700 });
		return withFileLock(path.join(this.#dir, "queue"), async () => {
			const existing = await eventFiles(this.#dir);
			if (existing.includes(eventFile(id))) return 0;
			if (existing.length + 1 > this.#maxEvents) {
				throw new Error(`Dakera outbox full (${existing.length} undelivered memories); memory NOT queued.`);
			}
			const file = path.join(this.#dir, eventFile(id));
			try {
				await writeFileAtomically(file, JSON.stringify(event));
				await syncDirectory(this.#dir);
			} catch (error) {
				await fs.rm(file, { force: true });
				throw new Error("Dakera outbox write failed; memory NOT queued.", { cause: error });
			}
			return 1;
		});
	}

	/**
	 * Parks a batch in quarantine without a delivery attempt — for writes the
	 * server already refused for good. Returns whether it is new: an identical
	 * batch is parked once. Its review period starts now.
	 */
	async park(
		call: { sessionId: string; toolCallId: string },
		items: readonly DakeraRetainItem[],
		note: string,
	): Promise<boolean> {
		const { id, event } = this.#prepare(call, items, note);
		const dir = this.quarantineDir;
		await fs.mkdir(dir, { recursive: true, mode: 0o700 });
		return withFileLock(dir, async () => {
			const file = path.join(dir, eventFile(id));
			try {
				await fs.access(file);
				return false;
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
			await writeFileAtomically(file, JSON.stringify(event));
			const now = new Date();
			await fs.utimes(file, now, now);
			await syncDirectory(dir);
			return true;
		});
	}

	/** Undelivered events in this destination; a destination never written has none. */
	async pending(): Promise<number> {
		try {
			return (await eventFiles(this.#dir)).length;
		} catch (error) {
			if (isEnoent(error)) return 0;
			throw error;
		}
	}

	/** Queued batches, oldest first, for `/memory queue`. */
	async peek(limit = 10): Promise<Array<{ id: string; items: number; preview: string }>> {
		let names: string[];
		try {
			names = await eventFiles(this.#dir);
		} catch (error) {
			if (isEnoent(error)) return [];
			throw error;
		}
		const entries = await Promise.all(
			names.map(async name => ({ name, mtime: (await fs.stat(path.join(this.#dir, name))).mtimeMs })),
		);
		entries.sort((a, b) => a.mtime - b.mtime || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		const peeked: Array<{ id: string; items: number; preview: string }> = [];
		for (const { name } of entries.slice(0, limit)) {
			try {
				const event = JSON.parse(await Bun.file(path.join(this.#dir, name)).text()) as DakeraOutboxEvent;
				const first = event.items[0]?.content ?? "";
				peeked.push({ id: event.id, items: event.items.length, preview: first.slice(0, 80) });
			} catch {
				// A malformed event is a drain's finding, not a preview's blocker.
			}
		}
		return peeked;
	}

	/**
	 * Sends this destination's events. Stops at the first retryable failure —
	 * events stay on disk for the next drain — and quarantines refused, malformed,
	 * and expired events instead of retrying them forever.
	 */
	async drain(deliver: (event: DakeraOutboxEvent) => Promise<DakeraDelivery>): Promise<DakeraDrainReport> {
		const report: DakeraDrainReport = { busy: false, delivered: 0, quarantined: 0, kept: 0 };
		try {
			await fs.access(this.#dir);
		} catch (error) {
			if (isEnoent(error)) {
				// A destination that only ever parked events has no queue dir;
				// parked events still expire, so the review period never leaks.
				await this.#pruneQuarantine();
				return report;
			}
			throw error;
		}
		if (deliveries.has(this.#dir)) {
			report.busy = true;
			return report;
		}
		const settled = Promise.withResolvers<void>();
		deliveries.set(this.#dir, settled.promise);
		const lease = tryAcquireFileLock(path.join(this.#dir, "drain"));
		if (!lease) {
			deliveries.delete(this.#dir);
			report.busy = true;
			return report;
		}
		try {
			await this.#deliver(deliver, report);
		} finally {
			if (deliveries.get(this.#dir) === settled.promise) deliveries.delete(this.#dir);
			settled.resolve();
			lease.release();
		}
		await this.#pruneQuarantine();
		return report;
	}

	async #deliver(
		deliver: (event: DakeraOutboxEvent) => Promise<DakeraDelivery>,
		report: DakeraDrainReport,
	): Promise<void> {
		const now = Date.now();
		const invalid: string[] = [];
		const pending: Pending[] = [];
		for (const name of await eventFiles(this.#dir)) {
			const file = path.join(this.#dir, name);
			const entry = await readEvent(file, now);
			if (entry) pending.push(entry);
			else invalid.push(file);
		}
		report.quarantined += await this.#quarantine(invalid);
		pending.sort(byPublication);
		for (const entry of pending) {
			let outcome: DakeraDelivery;
			try {
				outcome = await deliver(entry.event);
			} catch (error) {
				outcome = { error: error instanceof Error ? error.message : String(error) };
			}
			if (outcome === "accepted") {
				await fs.rm(entry.file, { force: true });
				report.delivered += 1;
			} else if (outcome === "rejected") {
				report.quarantined += await this.#quarantine([entry.file]);
			} else {
				report.error = outcome.error;
				break;
			}
		}
		report.kept = await this.pending();
	}

	/** Events are stored at rest: strip terminal controls, the bearer token, and recognizable secrets. */
	#clean(text: string): string {
		return redactMemorySecrets(sanitizeText(this.#apiToken ? text.replaceAll(this.#apiToken, "[REDACTED]") : text));
	}

	#cleanItem(item: DakeraRetainItem): DakeraRetainItem {
		const cleaned: DakeraRetainItem = { content: this.#clean(item.content) };
		if (item.context !== undefined) cleaned.context = this.#clean(item.context);
		if (item.memoryType !== undefined) cleaned.memoryType = item.memoryType;
		if (item.importance !== undefined) cleaned.importance = item.importance;
		if (item.verified !== undefined) cleaned.verified = item.verified;
		if (item.tags !== undefined) cleaned.tags = item.tags.map(tag => this.#clean(tag));
		if (item.trigger !== undefined) cleaned.trigger = item.trigger;
		return cleaned;
	}

	/** Moves `files` to quarantine and starts their review period. */
	async #quarantine(files: string[]): Promise<number> {
		if (files.length === 0) return 0;
		const dir = this.quarantineDir;
		await fs.mkdir(dir, { recursive: true, mode: 0o700 });
		return withFileLock(dir, async () => {
			const now = new Date();
			for (const file of files) {
				const target = path.join(dir, path.basename(file));
				await fs.rename(file, target);
				// The review period starts now, not at enqueue.
				await fs.utimes(target, now, now);
			}
			return files.length;
		});
	}

	/** Deletes quarantined events past their review period. */
	async #pruneQuarantine(): Promise<void> {
		const dir = this.quarantineDir;
		try {
			await fs.access(dir);
		} catch (error) {
			if (isEnoent(error)) return;
			throw error;
		}
		await withFileLock(dir, async () => {
			const cutoff = Date.now() - QUARANTINE_TTL_MS;
			for (const name of await fs.readdir(dir)) {
				const file = path.join(dir, name);
				try {
					if ((await fs.stat(file)).mtimeMs < cutoff) await fs.rm(file, { force: true });
				} catch (error) {
					if (!isEnoent(error)) throw error;
				}
			}
		});
	}
}
