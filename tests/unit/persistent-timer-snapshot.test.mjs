import test from "node:test";
import assert from "node:assert/strict";
import { getPersistentTimerSnapshot } from "../../lib/alerts/timing-rules.ts";

const startedAt = "2026-11-29T10:00:00.000Z";
const now = Date.parse("2026-11-29T10:20:00.000Z");

function operation(overrides = {}) {
  return {
    id: "operation-1",
    status: "running",
    started_at: startedAt,
    paused_at: null,
    planned_minutes: 60,
    paused_seconds: 300,
    ...overrides,
  };
}

test("running timer end includes previously completed pauses", () => {
  assert.deepEqual(
    getPersistentTimerSnapshot(operation(), now),
    {
      mode: "running",
      operationId: "operation-1",
      endAtEpochMs: Date.parse("2026-11-29T11:05:00.000Z"),
    },
  );
});

test("paused timer subtracts elapsed running time but not paused time", () => {
  assert.deepEqual(
    getPersistentTimerSnapshot(operation({
      status: "paused",
      paused_at: "2026-11-29T10:20:00.000Z",
    }), now),
    {
      mode: "paused",
      operationId: "operation-1",
      remainingMs: 45 * 60_000,
    },
  );
});

test("a just-paused operation retains its full duration", () => {
  assert.deepEqual(
    getPersistentTimerSnapshot(operation({
      status: "paused",
      paused_at: startedAt,
      paused_seconds: 0,
    }), now),
    {
      mode: "paused",
      operationId: "operation-1",
      remainingMs: 60 * 60_000,
    },
  );
});

test("completed operations never produce a persistent countdown", () => {
  assert.equal(
    getPersistentTimerSnapshot(operation({ status: "completed" }), now),
    null,
  );
});

test("invalid pause timestamps never produce a paused countdown", () => {
  assert.equal(
    getPersistentTimerSnapshot(operation({
      status: "paused",
      paused_at: "not-a-date",
    }), now),
    null,
  );
  assert.equal(
    getPersistentTimerSnapshot(operation({
      status: "paused",
      paused_at: "2026-11-29T10:20:00.000Z",
      paused_seconds: 1.5,
    }), now),
    null,
  );
});
