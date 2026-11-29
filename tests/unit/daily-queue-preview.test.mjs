import assert from "node:assert/strict";
import test from "node:test";
import { previewDailyQueueWithExceptions } from "../../lib/daily-queue-preview.ts";

const entry = (id, subscriberId, branchId, sortOrder) => ({
  id,
  scheduleEntryId: id,
  subscriberId,
  subscriberName: subscriberId,
  branchId,
  plannedMinutes: 30,
  sortOrder,
  sourceType: "weekly",
});

test("applies date exceptions before interleaving branches for the daily queue", () => {
  const weekly = [
    entry("a-1", "subscriber-a1", "branch-a", 0),
    entry("a-2", "subscriber-a2", "branch-a", 1),
    entry("b-1", "subscriber-b1", "branch-b", 2),
  ];
  const result = previewDailyQueueWithExceptions("2026-11-29", weekly, [{
    id: "extra-c1",
    kind: "add",
    targetDate: "2026-11-29",
    sourceType: "additional_guest",
    subscriberId: null,
    subscriberName: "ضيف",
    branchId: "branch-c",
    plannedMinutes: 20,
    reason: "حصة إضافية",
  }]);
  assert.deepEqual(result.map((item) => item.id), ["a-1", "b-1", "a-2", "extra-c1"]);
});

test("a skip can expose a different branch so adjacent same-branch turns are avoided", () => {
  const weekly = [
    entry("a-1", "subscriber-a1", "branch-a", 0),
    entry("a-2", "subscriber-a2", "branch-a", 1),
    entry("b-1", "subscriber-b1", "branch-b", 2),
  ];
  const result = previewDailyQueueWithExceptions("2026-11-29", weekly, [{
    id: "skip-a1",
    kind: "skip",
    sourceDate: "2026-11-29",
    scheduleEntryId: "a-1",
    reason: "طلب المشترك",
  }]);
  assert.deepEqual(result.map((item) => item.id), ["a-2", "b-1"]);
});
