import assert from "node:assert/strict";
import test from "node:test";
import {
  assertSyncBatchLimit,
  classifySyncHttpStatus,
  getCommittedSyncCursor,
  getSyncRetryDelayMs,
  validateSyncEventEnvelope,
} from "../../lib/offline/sync-protocol.ts";

const validEnvelope = {
  eventId: "event-1",
  idempotencyKey: "device-1:event-1",
  organizationId: "org-1",
  actorId: "user-1",
  deviceId: "device-1",
  aggregateType: "pump_operation",
  aggregateId: "operation-1",
  eventType: "operation_paused",
  occurredAt: "2026-11-28T18:00:00.000Z",
};

test("validates immutable identity and routing metadata before queuing", () => {
  assert.doesNotThrow(() => validateSyncEventEnvelope(validEnvelope));
  assert.throws(
    () => validateSyncEventEnvelope({ ...validEnvelope, organizationId: "" }),
    /organization ID is required/,
  );
  assert.throws(
    () => validateSyncEventEnvelope({ ...validEnvelope, occurredAt: "not-a-date" }),
    /valid ISO date-time/,
  );
  assert.throws(
    () => validateSyncEventEnvelope({ ...validEnvelope, idempotencyKey: "x".repeat(129) }),
    /128 characters/,
  );
});

test("retry delay grows exponentially and is capped at five minutes", () => {
  assert.equal(getSyncRetryDelayMs(1), 2_000);
  assert.equal(getSyncRetryDelayMs(2), 4_000);
  assert.equal(getSyncRetryDelayMs(3), 8_000);
  assert.equal(getSyncRetryDelayMs(20), 300_000);
  assert.throws(() => getSyncRetryDelayMs(0), /positive safe integer/);
});

test("classifies sync responses into retry, conflict, auth-blocked and terminal states", () => {
  assert.equal(classifySyncHttpStatus(201), "synced");
  assert.equal(classifySyncHttpStatus(409), "conflict");
  assert.equal(classifySyncHttpStatus(401), "blocked");
  assert.equal(classifySyncHttpStatus(403), "blocked");
  assert.equal(classifySyncHttpStatus(429), "retry");
  assert.equal(classifySyncHttpStatus(503), "retry");
  assert.equal(classifySyncHttpStatus(422), "permanent_failure");
  assert.throws(() => classifySyncHttpStatus(700), /100 to 599/);
});

test("does not advance an opaque cursor until the full page is applied", () => {
  assert.equal(getCommittedSyncCursor({
    currentCursor: "cursor-a",
    incomingCursor: "cursor-b",
    allPageEventsProcessed: false,
  }), "cursor-a");
  assert.equal(getCommittedSyncCursor({
    currentCursor: "cursor-a",
    incomingCursor: "cursor-b",
    allPageEventsProcessed: true,
  }), "cursor-b");
  assert.equal(getCommittedSyncCursor({
    currentCursor: "cursor-a",
    incomingCursor: null,
    allPageEventsProcessed: true,
  }), "cursor-a");
});

test("sync batch size is bounded", () => {
  assert.doesNotThrow(() => assertSyncBatchLimit(50));
  assert.throws(() => assertSyncBatchLimit(0), /1 to 100/);
  assert.throws(() => assertSyncBatchLimit(101), /1 to 100/);
});
