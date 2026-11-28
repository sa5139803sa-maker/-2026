import assert from "node:assert/strict";
import test from "node:test";
import { runOfflineSyncCycle } from "../../lib/offline/sync-engine.ts";

const event = {
  eventId: "event-1",
  idempotencyKey: "device-1:event-1",
  organizationId: "org-1",
  actorId: "user-1",
  deviceId: "device-1",
  aggregateType: "pump_operation",
  aggregateId: "operation-1",
  eventType: "operation_paused",
  occurredAt: "2026-11-28T18:00:00.000Z",
  payloadCiphertext: "v1:encrypted-payload",
  attemptCount: 2,
  nextAttemptAt: "2026-11-28T18:00:00.000Z",
};

function createStorage(overrides = {}) {
  const state = {
    claimed: [event],
    decrypted: { reason: "انقطاع الكهرباء" },
    cursor: "cursor-before",
    actions: [],
    applied: [],
    ...overrides,
  };
  return {
    state,
    async claimOutboxBatch() { return state.claimed; },
    async decryptPayload() { return state.decrypted; },
    async markSynced(...args) { state.actions.push(["synced", ...args]); return true; },
    async markRetry(...args) { state.actions.push(["retry", ...args]); return true; },
    async markTerminal(...args) { state.actions.push(["terminal", ...args]); return true; },
    async markConflict(...args) { state.actions.push(["conflict", ...args]); return true; },
    async getCursor() { return state.cursor; },
    async applyIncomingEvent(item) {
      if (state.failApplyId === item.envelope.eventId) throw new Error("apply_failed");
      state.applied.push(item.envelope.eventId);
    },
    async storeCursor(...args) {
      state.actions.push(["cursor", ...args]);
      state.cursor = args[1];
    },
  };
}

function createTransport(response = { status: 200, serverEventId: "server-event-1" }, page = {
  events: [{
    envelope: {
      eventId: "server-in-1",
      idempotencyKey: "server:in-1",
      organizationId: "org-1",
      actorId: "user-2",
      deviceId: "device-2",
      aggregateType: "subscriber",
      aggregateId: "subscriber-1",
      eventType: "subscriber_updated",
      occurredAt: "2026-11-28T18:02:00.000Z",
    },
    payload: { fullName: "مشترك جديد" },
    serverVersion: "v5",
  }],
  nextCursor: "cursor-after",
}) {
  return {
    pushed: [],
    async pushEvent(input) {
      this.pushed.push(input);
      return response;
    },
    async pullEvents() { return page; },
  };
}

test("pushes encrypted outbox records with their idempotency keys and commits a complete pull page", async () => {
  const storage = createStorage();
  const transport = createTransport();
  const result = await runOfflineSyncCycle("org-1", storage, transport, {
    now: () => Date.parse("2026-11-28T18:05:00.000Z"),
  });

  assert.equal(result.claimed, 1);
  assert.equal(result.synced, 1);
  assert.equal(result.pulled, 1);
  assert.equal(result.cursorAdvanced, true);
  assert.equal(transport.pushed[0].idempotencyKey, event.idempotencyKey);
  assert.deepEqual(transport.pushed[0].payload, { reason: "انقطاع الكهرباء" });
  assert.deepEqual(storage.state.applied, ["server-in-1"]);
  assert.equal(storage.state.cursor, "cursor-after");
});

test("does not advance an incoming cursor when any event in the page fails to apply", async () => {
  const storage = createStorage({ claimed: [] , failApplyId: "server-in-2" });
  const page = {
    events: [
      {
        envelope: {
          eventId: "server-in-1", idempotencyKey: "server:1", organizationId: "org-1",
          actorId: "u", deviceId: "d", aggregateType: "pump", aggregateId: "p",
          eventType: "pump_updated", occurredAt: "2026-11-28T18:00:00Z",
        },
        payload: { status: "paused" }, serverVersion: null,
      },
      {
        envelope: {
          eventId: "server-in-2", idempotencyKey: "server:2", organizationId: "org-1",
          actorId: "u", deviceId: "d", aggregateType: "pump", aggregateId: "p",
          eventType: "pump_updated", occurredAt: "2026-11-28T18:01:00Z",
        },
        payload: { status: "active" }, serverVersion: null,
      },
    ],
    nextCursor: "cursor-after",
  };
  const result = await runOfflineSyncCycle("org-1", storage, createTransport(undefined, page), {
    now: () => Date.parse("2026-11-28T18:05:00.000Z"),
  });

  assert.equal(result.cursorAdvanced, false);
  assert.equal(storage.state.cursor, "cursor-before");
  assert.deepEqual(storage.state.applied, ["server-in-1"]);
  assert.ok(result.errors.includes("server-in-2:apply_failed"));
});

test("retries transient server errors with bounded exponential delay", async () => {
  const storage = createStorage();
  const transport = createTransport({ status: 503, errorCode: "database_unavailable" }, {
    events: [],
    nextCursor: null,
  });
  await runOfflineSyncCycle("org-1", storage, transport, {
    now: () => Date.parse("2026-11-28T18:05:00.000Z"),
  });

  const retry = storage.state.actions.find((action) => action[0] === "retry");
  assert.equal(retry[1], event.eventId);
  assert.equal(retry[2], "2026-11-28T18:05:08.000Z");
  assert.equal(retry[3], "database_unavailable");
});

test("stores 409 server snapshots as conflicts without advancing them as synced", async () => {
  const storage = createStorage();
  const transport = createTransport({
    status: 409,
    errorCode: "version_conflict",
    serverPayload: { status: "completed" },
    serverVersion: "v9",
  }, { events: [], nextCursor: null });
  const result = await runOfflineSyncCycle("org-1", storage, transport, {
    now: () => Date.parse("2026-11-28T18:05:00.000Z"),
  });

  assert.equal(result.conflicted, 1);
  assert.equal(result.synced, 0);
  const conflict = storage.state.actions.find((action) => action[0] === "conflict");
  assert.equal(conflict[1].eventId, event.eventId);
  assert.deepEqual(conflict[2], { status: "completed" });
  assert.equal(conflict[3], "v9");
});

test("blocks events on authorization errors and marks invalid payload responses terminal", async () => {
  const blockedStorage = createStorage();
  const blockedResult = await runOfflineSyncCycle(
    "org-1",
    blockedStorage,
    createTransport({ status: 401, errorCode: "session_expired" }, { events: [], nextCursor: null }),
  );
  assert.equal(blockedResult.blocked, 1);
  assert.deepEqual(blockedStorage.state.actions[0], ["terminal", event.eventId, "blocked", "session_expired"]);

  const failedStorage = createStorage();
  const failedResult = await runOfflineSyncCycle(
    "org-1",
    failedStorage,
    createTransport({ status: 422, errorCode: "invalid_transition" }, { events: [], nextCursor: null }),
  );
  assert.equal(failedResult.permanentlyFailed, 1);
  assert.deepEqual(failedStorage.state.actions[0], ["terminal", event.eventId, "permanent_failure", "invalid_transition"]);
});

test("rejects empty organization IDs and invalid batch limits", async () => {
  const storage = createStorage();
  const transport = createTransport();
  await assert.rejects(() => runOfflineSyncCycle("", storage, transport), /Organization ID is required/);
  await assert.rejects(() => runOfflineSyncCycle("org-1", storage, transport, { batchLimit: 101 }), /1 to 100/);
});


test("retries a successful HTTP response when the server event ID is missing", async () => {
  const storage = createStorage();
  const transport = createTransport({ status: 201 }, { events: [], nextCursor: null });
  const result = await runOfflineSyncCycle("org-1", storage, transport, {
    now: () => Date.parse("2026-11-28T18:05:00.000Z"),
  });
  assert.equal(result.retried, 1);
  const retry = storage.state.actions.find((action) => action[0] === "retry");
  assert.equal(retry[3], "missing_server_event_id");
});
