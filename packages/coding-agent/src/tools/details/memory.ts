/** Number of memories accepted by retain. */
export interface MemoryRetainDetails {
	count: number;
	/** Memories parked in the durable outbox because the server did not answer. */
	queued?: number;
}
