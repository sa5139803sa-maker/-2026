import { Platform } from "react-native";
import * as SQLite from "expo-sqlite";
import type { SQLiteDatabase } from "expo-sqlite";
import { androidOfflinePayloadCipher } from "@/lib/offline/secure-payload-cipher";
import {
  assertSyncBatchLimit,
  validateSyncEventEnvelope,
  getSyncRetryDelayMs,
  type SyncEventEnvelope,
} from "@/lib/offline/sync-protocol";

export const OFFLINE_DATABASE_NAME = "water-management-offline.db";
const DATABASE_VERSION = 1;

let databasePromise: Promise<SQLiteDatabase> | null = null;

const SCHEMA_V1 = `
  CREATE TABLE IF NOT EXISTS sync_outbox (
    event_id TEXT PRIMARY KEY NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    organization_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    aggregate_type TEXT NOT NULL,
    aggregate_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    payload_ciphertext TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'in_flight', 'synced', 'retry', 'conflict', 'blocked', 'permanent_failure')),
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    next_attempt_at TEXT NOT NULL,
    last_error_code TEXT,
    server_event_id TEXT,
    synced_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS sync_outbox_ready_idx
    ON sync_outbox (organization_id, status, next_attempt_at, created_at);

  CREATE TABLE IF NOT EXISTS sync_cursors (
    scope_key TEXT PRIMARY KEY NOT NULL,
    cursor_value TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sync_conflicts (
    conflict_id TEXT PRIMARY KEY NOT NULL,
    event_id TEXT NOT NULL REFERENCES sync_outbox(event_id) ON DELETE RESTRICT,
    aggregate_type TEXT NOT NULL,
    aggregate_id TEXT NOT NULL,
    local_payload_ciphertext TEXT NOT NULL,
    server_payload_ciphertext TEXT NOT NULL,
    server_version TEXT,
    status TEXT NOT NULL DEFAULT 'open'
      CHECK (status IN ('open', 'resolved', 'ignored')),
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );

  CREATE INDEX IF NOT EXISTS sync_conflicts_status_idx
    ON sync_conflicts (status, created_at);
`;

async function migrateDatabase(db: SQLiteDatabase): Promise<void> {
  await db.execAsync("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  const versionRow = await db.getFirstAsync<{ user_version: number }>("PRAGMA user_version");
  if (!versionRow) throw new Error("Could not read the offline database schema version.");
  if (versionRow.user_version > DATABASE_VERSION) {
    throw new Error("This app version cannot open a newer offline database. Update the app before continuing.");
  }
  if (versionRow.user_version === DATABASE_VERSION) return;

  await db.withTransactionAsync(async () => {
    if (versionRow.user_version < 1) {
      await db.execAsync(SCHEMA_V1);
    }
    await db.execAsync("PRAGMA user_version = 1;");
  });
}

/**
 * Open the local sync store once per JS runtime. The web build intentionally
 * does not open this native-first store; the standalone Next.js web app uses
 * server-side Supabase access instead.
 */
export async function getOfflineDatabase(): Promise<SQLiteDatabase> {
  if (Platform.OS === "web") {
    throw new Error("The offline SQLite store is available in the native app only.");
  }
  if (!databasePromise) {
    databasePromise = SQLite.openDatabaseAsync(OFFLINE_DATABASE_NAME)
      .then(async (db) => {
        await migrateDatabase(db);
        return db;
      })
      .catch((error) => {
        databasePromise = null;
        throw error;
      });
  }
  return databasePromise;
}

export type OfflineOutboxEvent = SyncEventEnvelope & {
  payload: unknown;
};

export type OfflinePayloadCipher = {
  encrypt(plaintext: string): Promise<string>;
  decrypt(ciphertext: string): Promise<string>;
};

export type ClaimedOutboxEvent = SyncEventEnvelope & {
  /** Ciphertext read from SQLite; decrypt only immediately before authorized processing. */
  payloadCiphertext: string;
  attemptCount: number;
  nextAttemptAt: string;
};

type OutboxRow = {
  event_id: string;
  idempotency_key: string;
  organization_id: string;
  actor_id: string;
  device_id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  occurred_at: string;
  payload_ciphertext: string;
  attempt_count: number;
  next_attempt_at: string;
};

function serializePayload(payload: unknown): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    throw new TypeError("Outbox payload must be JSON-serializable.");
  }
  if (serialized === undefined) {
    throw new TypeError("Outbox payload must be JSON-serializable.");
  }
  return serialized;
}

function fromRow(row: OutboxRow): ClaimedOutboxEvent {
  return {
    eventId: row.event_id,
    idempotencyKey: row.idempotency_key,
    organizationId: row.organization_id,
    actorId: row.actor_id,
    deviceId: row.device_id,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    eventType: row.event_type,
    occurredAt: row.occurred_at,
    payloadCiphertext: row.payload_ciphertext,
    attemptCount: row.attempt_count,
    nextAttemptAt: row.next_attempt_at,
  };
}

/**
 * Insert the local mutation's encrypted sync intent. The idempotency key is
 * unique so retries of the same client event return the existing event ID.
 */
export async function enqueueOfflineEvent(
  event: OfflineOutboxEvent,
  payloadCipher: OfflinePayloadCipher = androidOfflinePayloadCipher,
): Promise<string> {
  validateSyncEventEnvelope(event);
  if (!payloadCipher || typeof payloadCipher.encrypt !== "function") {
    throw new TypeError("A secure payload encryption provider is required before queueing an event.");
  }
  const plaintext = serializePayload(event.payload);
  const payloadCiphertext = await payloadCipher.encrypt(plaintext);
  if (typeof payloadCiphertext !== "string" || !payloadCiphertext.trim()) {
    throw new Error("The payload encryption provider returned an empty ciphertext.");
  }
  const db = await getOfflineDatabase();
  const now = new Date().toISOString();
  let resultEventId = event.eventId;

  await db.withTransactionAsync(async () => {
    const existing = await db.getFirstAsync<{ event_id: string }>(
      "SELECT event_id FROM sync_outbox WHERE idempotency_key = ?",
      event.idempotencyKey,
    );
    if (existing) {
      resultEventId = existing.event_id;
      return;
    }

    await db.runAsync(
      `INSERT INTO sync_outbox (
        event_id, idempotency_key, organization_id, actor_id, device_id,
        aggregate_type, aggregate_id, event_type, occurred_at,
        payload_ciphertext, status, attempt_count, next_attempt_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
      event.eventId,
      event.idempotencyKey,
      event.organizationId,
      event.actorId,
      event.deviceId,
      event.aggregateType,
      event.aggregateId,
      event.eventType,
      event.occurredAt,
      payloadCiphertext,
      now,
      now,
    );
  });

  return resultEventId;
}

/**
 * Atomically claim a bounded batch for one organization. The caller must send
 * each event using its idempotency key and mark its result before claiming it
 * again. Events from another organization are never included in the batch.
 */
export async function claimOfflineOutboxBatch(
  organizationId: string,
  nowIso: string,
  limit = 25,
): Promise<ClaimedOutboxEvent[]> {
  if (!organizationId.trim()) throw new TypeError("Organization ID is required.");
  if (!Number.isFinite(Date.parse(nowIso))) throw new TypeError("A valid current timestamp is required.");
  assertSyncBatchLimit(limit);

  const db = await getOfflineDatabase();
  const claimed: ClaimedOutboxEvent[] = [];

  await db.withTransactionAsync(async () => {
    const rows = await db.getAllAsync<OutboxRow>(
      `SELECT event_id, idempotency_key, organization_id, actor_id, device_id,
        aggregate_type, aggregate_id, event_type, occurred_at, payload_ciphertext,
        attempt_count, next_attempt_at
       FROM sync_outbox
       WHERE organization_id = ?
         AND status IN ('pending', 'retry')
         AND next_attempt_at <= ?
       ORDER BY created_at ASC, event_id ASC
       LIMIT ?`,
      organizationId,
      nowIso,
      limit,
    );

    for (const row of rows) {
      const update = await db.runAsync(
        `UPDATE sync_outbox
         SET status = 'in_flight', attempt_count = attempt_count + 1
         WHERE event_id = ? AND status IN ('pending', 'retry')`,
        row.event_id,
      );
      if (update.changes > 0) {
        claimed.push(fromRow({ ...row, attempt_count: row.attempt_count + 1 }));
      }
    }
  });

  return claimed;
}

export async function markOfflineEventSynced(
  eventId: string,
  serverEventId: string,
  syncedAt: string,
): Promise<boolean> {
  if (!eventId.trim() || !serverEventId.trim() || !Number.isFinite(Date.parse(syncedAt))) {
    throw new TypeError("Valid event IDs and sync timestamp are required.");
  }
  const db = await getOfflineDatabase();
  const result = await db.runAsync(
    `UPDATE sync_outbox
     SET status = 'synced', server_event_id = ?, synced_at = ?, last_error_code = NULL
     WHERE event_id = ? AND status = 'in_flight'`,
    serverEventId,
    syncedAt,
    eventId,
  );
  return result.changes === 1;
}

export async function markOfflineEventForRetry(
  eventId: string,
  nextAttemptAt: string,
  errorCode: string,
): Promise<boolean> {
  if (!eventId.trim() || !Number.isFinite(Date.parse(nextAttemptAt)) || !errorCode.trim()) {
    throw new TypeError("A retry requires an event ID, next-attempt time, and error code.");
  }
  const db = await getOfflineDatabase();
  const result = await db.runAsync(
    `UPDATE sync_outbox
     SET status = 'retry', next_attempt_at = ?, last_error_code = ?
     WHERE event_id = ? AND status = 'in_flight'`,
    nextAttemptAt,
    errorCode.slice(0, 120),
    eventId,
  );
  return result.changes === 1;
}

export async function storeOfflineSyncCursor(
  scopeKey: string,
  cursor: string | null,
  updatedAt: string,
): Promise<void> {
  if (!scopeKey.trim() || !Number.isFinite(Date.parse(updatedAt))) {
    throw new TypeError("A sync scope and valid cursor timestamp are required.");
  }
  const db = await getOfflineDatabase();
  await db.runAsync(
    `INSERT INTO sync_cursors (scope_key, cursor_value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(scope_key) DO UPDATE SET
       cursor_value = excluded.cursor_value,
       updated_at = excluded.updated_at`,
    scopeKey,
    cursor,
    updatedAt,
  );
}


function assertCiphertext(value: string, label: string): void {
  if (typeof value !== "string" || value.trim().length < 16) {
    throw new TypeError(label + " must be a non-empty ciphertext.");
  }
}

/** Persist a server conflict without replacing the local or server version. */
export async function markOfflineEventConflict(args: {
  eventId: string;
  conflictId: string;
  serverPayloadCiphertext: string;
  serverVersion: string | null;
  createdAt: string;
}): Promise<boolean> {
  if (!args.eventId.trim() || !args.conflictId.trim()
      || !Number.isFinite(Date.parse(args.createdAt))) {
    throw new TypeError("A conflict requires valid event IDs and a timestamp.");
  }
  assertCiphertext(args.serverPayloadCiphertext, "Server conflict payload");
  const db = await getOfflineDatabase();
  let stored = false;

  await db.withTransactionAsync(async () => {
    const local = await db.getFirstAsync<{
      event_id: string;
      aggregate_type: string;
      aggregate_id: string;
      payload_ciphertext: string;
    }>(
      `SELECT event_id, aggregate_type, aggregate_id, payload_ciphertext
       FROM sync_outbox
       WHERE event_id = ? AND status = 'in_flight'`,
      args.eventId,
    );
    if (!local) return;

    await db.runAsync(
      `INSERT OR IGNORE INTO sync_conflicts (
        conflict_id, event_id, aggregate_type, aggregate_id,
        local_payload_ciphertext, server_payload_ciphertext,
        server_version, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
      args.conflictId,
      local.event_id,
      local.aggregate_type,
      local.aggregate_id,
      local.payload_ciphertext,
      args.serverPayloadCiphertext,
      args.serverVersion,
      args.createdAt,
    );
    const update = await db.runAsync(
      `UPDATE sync_outbox
       SET status = 'conflict', last_error_code = 'server_conflict'
       WHERE event_id = ? AND status = 'in_flight'`,
      args.eventId,
    );
    stored = update.changes === 1;
  });

  return stored;
}

/** Resolve a conflict and requeue the event only after a new payload was prepared. */
export async function requeueResolvedOfflineConflict(args: {
  conflictId: string;
  nextAttemptAt: string;
  resolvedAt: string;
}): Promise<boolean> {
  if (!args.conflictId.trim()
      || !Number.isFinite(Date.parse(args.nextAttemptAt))
      || !Number.isFinite(Date.parse(args.resolvedAt))) {
    throw new TypeError("Conflict resolution requires valid IDs and timestamps.");
  }
  const db = await getOfflineDatabase();
  let requeued = false;

  await db.withTransactionAsync(async () => {
    const conflict = await db.getFirstAsync<{ event_id: string; status: string }>(
      "SELECT event_id, status FROM sync_conflicts WHERE conflict_id = ?",
      args.conflictId,
    );
    if (!conflict || conflict.status !== "open") return;

    const updateEvent = await db.runAsync(
      `UPDATE sync_outbox
       SET status = 'retry', next_attempt_at = ?, last_error_code = NULL
       WHERE event_id = ? AND status = 'conflict'`,
      args.nextAttemptAt,
      conflict.event_id,
    );
    if (updateEvent.changes !== 1) return;

    await db.runAsync(
      `UPDATE sync_conflicts SET status = 'resolved', resolved_at = ?
       WHERE conflict_id = ? AND status = 'open'`,
      args.resolvedAt,
      args.conflictId,
    );
    requeued = true;
  });

  return requeued;
}

/**
 * Recover interrupted in-flight records after an app crash/restart. They are
 * never considered synced; they return to retry with bounded exponential delay.
 */
export async function recoverInterruptedOutboxEvents(args: {
  now: string;
  staleBefore: string;
  maximumRows?: number;
}): Promise<number> {
  if (!Number.isFinite(Date.parse(args.now)) || !Number.isFinite(Date.parse(args.staleBefore))) {
    throw new TypeError("Recovery requires valid timestamps.");
  }
  const maximumRows = args.maximumRows ?? 100;
  assertSyncBatchLimit(maximumRows);
  const db = await getOfflineDatabase();
  let recovered = 0;

  await db.withTransactionAsync(async () => {
    const rows = await db.getAllAsync<{
      event_id: string;
      attempt_count: number;
    }>(
      `SELECT event_id, attempt_count FROM sync_outbox
       WHERE status = 'in_flight' AND created_at <= ?
       ORDER BY created_at ASC, event_id ASC LIMIT ?`,
      args.staleBefore,
      maximumRows,
    );

    for (const row of rows) {
      const nextAttemptAt = new Date(
        Date.parse(args.now) + getSyncRetryDelayMs(Math.max(1, row.attempt_count)),
      ).toISOString();
      const update = await db.runAsync(
        `UPDATE sync_outbox
         SET status = 'retry', next_attempt_at = ?, last_error_code = 'interrupted_before_ack'
         WHERE event_id = ? AND status = 'in_flight'`,
        nextAttemptAt,
        row.event_id,
      );
      recovered += update.changes;
    }
  });

  return recovered;
}

/** Count current local state for a small sync-status indicator in the app. */
export async function getOfflineOutboxStatusCounts(organizationId: string): Promise<Record<string, number>> {
  if (!organizationId.trim()) throw new TypeError("Organization ID is required.");
  const db = await getOfflineDatabase();
  const rows = await db.getAllAsync<{ status: string; total: number }>(
    `SELECT status, count(*) AS total
     FROM sync_outbox WHERE organization_id = ?
     GROUP BY status`,
    organizationId,
  );
  return Object.fromEntries(rows.map((row) => [row.status, row.total]));
}


/** Decrypt an outbox event only immediately before its authorized sync handler. */
export async function decryptOfflineOutboxPayload(
  payloadCiphertext: string,
  payloadCipher: OfflinePayloadCipher = androidOfflinePayloadCipher,
): Promise<unknown> {
  if (typeof payloadCiphertext !== "string" || !payloadCiphertext.startsWith("v1:")) {
    throw new TypeError("Offline payload ciphertext format is invalid.");
  }
  const plaintext = await payloadCipher.decrypt(payloadCiphertext);
  try {
    return JSON.parse(plaintext) as unknown;
  } catch {
    throw new Error("Decrypted offline payload is not valid JSON.");
  }
}


export async function markOfflineEventTerminal(
  eventId: string,
  status: "blocked" | "permanent_failure",
  errorCode: string,
): Promise<boolean> {
  if (!eventId.trim() || !errorCode.trim()) {
    throw new TypeError("A terminal event status requires an event ID and error code.");
  }
  const db = await getOfflineDatabase();
  const result = await db.runAsync(
    `UPDATE sync_outbox
     SET status = ?, last_error_code = ?
     WHERE event_id = ? AND status = 'in_flight'`,
    status,
    errorCode.slice(0, 120),
    eventId,
  );
  return result.changes === 1;
}

export async function getOfflineSyncCursor(scopeKey: string): Promise<string | null> {
  if (!scopeKey.trim()) throw new TypeError("A sync scope key is required.");
  const db = await getOfflineDatabase();
  const row = await db.getFirstAsync<{ cursor_value: string | null }>(
    "SELECT cursor_value FROM sync_cursors WHERE scope_key = ?",
    scopeKey,
  );
  return row?.cursor_value ?? null;
}
