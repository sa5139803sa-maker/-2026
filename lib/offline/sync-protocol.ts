export type SyncStatus =
  | "synced"
  | "retry"
  | "conflict"
  | "blocked"
  | "permanent_failure";

export type SyncEventEnvelope = {
  eventId: string;
  idempotencyKey: string;
  organizationId: string;
  actorId: string;
  deviceId: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  occurredAt: string;
};

export type SyncCursorCommit = {
  currentCursor: string | null;
  incomingCursor: string | null;
  allPageEventsProcessed: boolean;
};

/** Validate the immutable routing and identity fields before storing an event. */
export function validateSyncEventEnvelope(event: SyncEventEnvelope): void {
  const required: Array<[string, string]> = [
    ["event ID", event.eventId],
    ["idempotency key", event.idempotencyKey],
    ["organization ID", event.organizationId],
    ["actor ID", event.actorId],
    ["device ID", event.deviceId],
    ["aggregate type", event.aggregateType],
    ["aggregate ID", event.aggregateId],
    ["event type", event.eventType],
    ["occurrence timestamp", event.occurredAt],
  ];
  for (const [label, value] of required) {
    if (typeof value !== "string" || !value.trim()) {
      throw new TypeError("Sync event " + label + " is required.");
    }
  }
  if (event.idempotencyKey.length > 128) {
    throw new RangeError("Sync idempotency key cannot exceed 128 characters.");
  }
  if (!Number.isFinite(Date.parse(event.occurredAt))) {
    throw new TypeError("Sync event occurrence timestamp must be a valid ISO date-time.");
  }
}

/** Exponential retry delay with a bounded ceiling; attemptCount is already incremented. */
export function getSyncRetryDelayMs(attemptCount: number): number {
  if (!Number.isSafeInteger(attemptCount) || attemptCount < 1) {
    throw new RangeError("Sync attempt count must be a positive safe integer.");
  }
  const baseDelayMs = 2_000;
  const maximumDelayMs = 5 * 60_000;
  return Math.min(maximumDelayMs, baseDelayMs * (2 ** Math.min(attemptCount - 1, 20)));
}

export function classifySyncHttpStatus(status: number): SyncStatus {
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    throw new RangeError("HTTP status must be an integer from 100 to 599.");
  }
  if (status >= 200 && status < 300) return "synced";
  if (status === 409) return "conflict";
  if (status === 401 || status === 403) return "blocked";
  if (status === 408 || status === 425 || status === 429 || status >= 500) return "retry";
  return "permanent_failure";
}

/**
 * Cursors are opaque tokens, not sortable timestamps. Advance only after every
 * record in the incoming page has been durably applied locally.
 */
export function getCommittedSyncCursor(input: SyncCursorCommit): string | null {
  if (!input.allPageEventsProcessed) return input.currentCursor;
  if (input.incomingCursor === null || !input.incomingCursor.trim()) {
    return input.currentCursor;
  }
  return input.incomingCursor;
}

export function assertSyncBatchLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError("Sync batch limit must be an integer from 1 to 100.");
  }
}
