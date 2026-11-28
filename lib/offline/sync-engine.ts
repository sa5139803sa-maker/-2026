import {
  assertSyncBatchLimit,
  classifySyncHttpStatus,
  getCommittedSyncCursor,
  getSyncRetryDelayMs,
  validateSyncEventEnvelope,
  type SyncEventEnvelope,
  type SyncStatus,
} from "./sync-protocol.ts";

export type StoredSyncEvent = SyncEventEnvelope & {
  payloadCiphertext: string;
  attemptCount: number;
  nextAttemptAt: string;
};

export type IncomingSyncEvent = {
  envelope: SyncEventEnvelope;
  payload: unknown;
  serverVersion: string | null;
};

export type PushEventResponse = {
  status: number;
  serverEventId?: string;
  serverVersion?: string | null;
  serverPayload?: unknown;
  errorCode?: string;
};

export type PullEventsResponse = {
  events: IncomingSyncEvent[];
  nextCursor: string | null;
};

export interface OfflineSyncStorage {
  claimOutboxBatch(
    organizationId: string,
    now: string,
    limit: number,
  ): Promise<StoredSyncEvent[]>;
  decryptPayload(ciphertext: string): Promise<unknown>;
  markSynced(eventId: string, serverEventId: string, syncedAt: string): Promise<boolean>;
  markRetry(eventId: string, nextAttemptAt: string, errorCode: string): Promise<boolean>;
  markTerminal(
    eventId: string,
    status: "blocked" | "permanent_failure",
    errorCode: string,
  ): Promise<boolean>;
  markConflict(
    event: StoredSyncEvent,
    serverPayload: unknown,
    serverVersion: string | null,
    createdAt: string,
  ): Promise<boolean>;
  getCursor(scopeKey: string): Promise<string | null>;
  applyIncomingEvent(event: IncomingSyncEvent): Promise<void>;
  storeCursor(scopeKey: string, cursor: string | null, updatedAt: string): Promise<void>;
}

export interface OfflineSyncTransport {
  pushEvent(input: {
    envelope: SyncEventEnvelope;
    payload: unknown;
    idempotencyKey: string;
  }): Promise<PushEventResponse>;
  pullEvents(input: {
    organizationId: string;
    cursor: string | null;
    limit: number;
  }): Promise<PullEventsResponse>;
}

export type SyncCycleSummary = {
  claimed: number;
  synced: number;
  retried: number;
  conflicted: number;
  blocked: number;
  permanentlyFailed: number;
  pulled: number;
  cursorAdvanced: boolean;
  errors: string[];
};

function asErrorCode(value: unknown, fallback: string): string {
  if (typeof value !== "string" || !value.trim()) return fallback;
  return value.trim().slice(0, 120);
}

function countStatus(summary: SyncCycleSummary, status: SyncStatus): void {
  if (status === "synced") summary.synced += 1;
  else if (status === "retry") summary.retried += 1;
  else if (status === "conflict") summary.conflicted += 1;
  else if (status === "blocked") summary.blocked += 1;
  else summary.permanentlyFailed += 1;
}

async function pushOutbox(
  organizationId: string,
  storage: OfflineSyncStorage,
  transport: OfflineSyncTransport,
  summary: SyncCycleSummary,
  now: () => number,
  batchLimit: number,
): Promise<void> {
  const claimedAt = new Date(now()).toISOString();
  const batch = await storage.claimOutboxBatch(organizationId, claimedAt, batchLimit);
  summary.claimed = batch.length;

  for (const event of batch) {
    let status: SyncStatus = "retry";
    let errorCode = "transport_error";

    try {
      const payload = await storage.decryptPayload(event.payloadCiphertext);
      const response = await transport.pushEvent({
        envelope: {
          eventId: event.eventId,
          idempotencyKey: event.idempotencyKey,
          organizationId: event.organizationId,
          actorId: event.actorId,
          deviceId: event.deviceId,
          aggregateType: event.aggregateType,
          aggregateId: event.aggregateId,
          eventType: event.eventType,
          occurredAt: event.occurredAt,
        },
        payload,
        idempotencyKey: event.idempotencyKey,
      });

      status = classifySyncHttpStatus(response.status);
      errorCode = asErrorCode(response.errorCode, "http_" + response.status);

      if (status === "synced") {
        if (!response.serverEventId?.trim()) {
          status = "retry";
          errorCode = "missing_server_event_id";
          const nextAttemptAt = new Date(
            now() + getSyncRetryDelayMs(Math.max(1, event.attemptCount)),
          ).toISOString();
          const saved = await storage.markRetry(event.eventId, nextAttemptAt, errorCode);
          if (!saved) throw new Error("outbox_retry_state_changed");
        } else {
          const saved = await storage.markSynced(
            event.eventId,
            response.serverEventId,
            new Date(now()).toISOString(),
          );
          if (!saved) throw new Error("outbox_ack_state_changed");
        }
      } else if (status === "conflict") {
        if (response.serverPayload === undefined) {
          status = "permanent_failure";
          errorCode = "missing_conflict_snapshot";
          const saved = await storage.markTerminal(event.eventId, status, errorCode);
          if (!saved) throw new Error("outbox_terminal_state_changed");
        } else {
          const saved = await storage.markConflict(
            event,
            response.serverPayload,
            response.serverVersion ?? null,
            new Date(now()).toISOString(),
          );
          if (!saved) throw new Error("outbox_conflict_state_changed");
        }
      } else if (status === "blocked" || status === "permanent_failure") {
        const saved = await storage.markTerminal(event.eventId, status, errorCode);
        if (!saved) throw new Error("outbox_terminal_state_changed");
      } else {
        const nextAttemptAt = new Date(
          now() + getSyncRetryDelayMs(Math.max(1, event.attemptCount)),
        ).toISOString();
        const saved = await storage.markRetry(event.eventId, nextAttemptAt, errorCode);
        if (!saved) throw new Error("outbox_retry_state_changed");
      }
    } catch (error) {
      const fallback = error instanceof Error ? error.message : "unknown_sync_error";
      const nextAttemptAt = new Date(
        now() + getSyncRetryDelayMs(Math.max(1, event.attemptCount)),
      ).toISOString();
      try {
        const saved = await storage.markRetry(event.eventId, nextAttemptAt, fallback);
        if (!saved) summary.errors.push(event.eventId + ":retry_state_changed");
        status = "retry";
        errorCode = fallback;
      } catch {
        summary.errors.push(event.eventId + ":retry_persist_failed");
        status = "retry";
        errorCode = fallback;
      }
    }

    countStatus(summary, status);
    if (status !== "synced") summary.errors.push(event.eventId + ":" + errorCode);
  }
}

async function pullInbox(
  organizationId: string,
  storage: OfflineSyncStorage,
  transport: OfflineSyncTransport,
  summary: SyncCycleSummary,
  now: () => number,
  batchLimit: number,
): Promise<void> {
  const scopeKey = "organization:" + organizationId;
  const currentCursor = await storage.getCursor(scopeKey);
  const page = await transport.pullEvents({
    organizationId,
    cursor: currentCursor,
    limit: batchLimit,
  });

  if (!Array.isArray(page.events)) {
    throw new TypeError("Sync transport returned an invalid event page.");
  }

  for (const event of page.events) {
    validateSyncEventEnvelope(event.envelope);
    try {
      await storage.applyIncomingEvent(event);
      summary.pulled += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : "incoming_event_apply_failed";
      summary.errors.push(event.envelope.eventId + ":" + message);
      return;
    }
  }

  const nextCursor = getCommittedSyncCursor({
    currentCursor,
    incomingCursor: page.nextCursor,
    allPageEventsProcessed: true,
  });

  if (nextCursor !== currentCursor) {
    await storage.storeCursor(scopeKey, nextCursor, new Date(now()).toISOString());
    summary.cursorAdvanced = true;
  }
}

/**
 * Run one bounded push/pull cycle for one organization.
 *
 * Domain event application is injected into the storage adapter and must be
 * transactional and idempotent by eventId/idempotencyKey. The cursor is only
 * saved after every event in the page has been applied successfully.
 */
export async function runOfflineSyncCycle(
  organizationId: string,
  storage: OfflineSyncStorage,
  transport: OfflineSyncTransport,
  options: {
    now?: () => number;
    batchLimit?: number;
  } = {},
): Promise<SyncCycleSummary> {
  if (!organizationId.trim()) throw new TypeError("Organization ID is required.");
  const now = options.now ?? Date.now;
  const batchLimit = options.batchLimit ?? 25;
  assertSyncBatchLimit(batchLimit);

  const summary: SyncCycleSummary = {
    claimed: 0,
    synced: 0,
    retried: 0,
    conflicted: 0,
    blocked: 0,
    permanentlyFailed: 0,
    pulled: 0,
    cursorAdvanced: false,
    errors: [],
  };

  await pushOutbox(organizationId, storage, transport, summary, now, batchLimit);
  try {
    await pullInbox(organizationId, storage, transport, summary, now, batchLimit);
  } catch (error) {
    summary.errors.push(error instanceof Error ? error.message : "sync_pull_failed");
  }

  return summary;
}
