-- Local SQLite schema for the offline synchronization substrate.
-- Keep event payloads encrypted before they enter sync_outbox. The local store
-- persists ciphertext only; encryption key storage/rotation is provided by the
-- platform-secure payload codec, not by this schema.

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
