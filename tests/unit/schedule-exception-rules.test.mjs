import assert from "node:assert/strict";
import test from "node:test";
import { applyScheduleExceptionsForDate } from "../../lib/schedule-exception-rules.ts";

const entry = (id, subscriberId, sortOrder, plannedMinutes = 30) => ({
  id,
  scheduleEntryId: id,
  subscriberId,
  subscriberName: subscriberId,
  branchId: "branch-a",
  plannedMinutes,
  sortOrder,
  sourceType: "weekly",
});

test("skip removes only the matching date entry and leaves the base template untouched", () => {
  const base = [entry("a", "subscriber-a", 0), entry("b", "subscriber-b", 1)];
  const before = structuredClone(base);
  const result = applyScheduleExceptionsForDate("2026-11-29", base, [{
    id: "exception-skip",
    kind: "skip",
    sourceDate: "2026-11-29",
    scheduleEntryId: "a",
    reason: "طلب المشترك",
  }]);
  assert.deepEqual(result.map((item) => item.id), ["b"]);
  assert.deepEqual(base, before);
});

test("move removes the entry from its source date and inserts its snapshot on the target date", () => {
  const moved = {
    id: "exception-move",
    kind: "move",
    sourceDate: "2026-11-29",
    targetDate: "2026-11-30",
    scheduleEntryId: "weekly-a",
    subscriberId: "subscriber-a",
    subscriberName: "المشترك أ",
    branchId: "branch-a",
    plannedMinutes: 45,
    reason: "تعذر الحضور في الموعد",
  };
  assert.deepEqual(
    applyScheduleExceptionsForDate("2026-11-29", [entry("weekly-a", "subscriber-a", 0)], [moved]),
    [],
  );
  const destination = applyScheduleExceptionsForDate("2026-11-30", [], [moved]);
  assert.deepEqual(destination.map((item) => ({
    id: item.id,
    subscriberId: item.subscriberId,
    plannedMinutes: item.plannedMinutes,
    sourceType: item.sourceType,
  })), [{
    id: "exception-move",
    subscriberId: "subscriber-a",
    plannedMinutes: 45,
    sourceType: "weekly_reassigned",
  }]);
});

test("one-time additional registered and guest sessions are appended", () => {
  const result = applyScheduleExceptionsForDate("2026-11-29", [], [
    {
      id: "extra-member",
      kind: "add",
      targetDate: "2026-11-29",
      sourceType: "additional_registered",
      subscriberId: "subscriber-a",
      subscriberName: "المشترك أ",
      branchId: "branch-a",
      plannedMinutes: 20,
      reason: "حصة إضافية",
    },
    {
      id: "extra-guest",
      kind: "add",
      targetDate: "2026-11-29",
      sourceType: "additional_guest",
      subscriberId: null,
      subscriberName: "ضيف جديد",
      branchId: null,
      plannedMinutes: 15,
      reason: "حالة طارئة",
    },
  ]);
  assert.deepEqual(result.map((item) => item.sourceType), [
    "additional_registered",
    "additional_guest",
  ]);
  assert.deepEqual(result.map((item) => item.sortOrder), [0, 1]);
});

test("duration adjustment affects only the selected schedule entry", () => {
  const result = applyScheduleExceptionsForDate("2026-11-29", [
    entry("a", "subscriber-a", 0, 30),
    entry("b", "subscriber-b", 1, 45),
  ], [{
    id: "adjust-a",
    kind: "adjust",
    date: "2026-11-29",
    scheduleEntryId: "a",
    plannedMinutes: 50,
    reason: "تعديل لمرة واحدة",
  }]);
  assert.deepEqual(result.map((item) => item.plannedMinutes), [50, 45]);
});

test("rejects invalid dates, missing reasons, invalid durations, and duplicate entry actions", () => {
  assert.throws(
    () => applyScheduleExceptionsForDate("2026-02-30", [], []),
    /valid YYYY-MM-DD/,
  );
  assert.throws(
    () => applyScheduleExceptionsForDate("2026-11-29", [], [{
      id: "bad",
      kind: "skip",
      sourceDate: "2026-11-29",
      scheduleEntryId: "a",
      reason: " ",
    }]),
    /requires a reason/,
  );
  assert.throws(
    () => applyScheduleExceptionsForDate("2026-11-29", [], [{
      id: "bad-minutes",
      kind: "add",
      targetDate: "2026-11-29",
      sourceType: "additional_guest",
      subscriberId: null,
      subscriberName: "ضيف",
      branchId: null,
      plannedMinutes: 0,
      reason: "حصة",
    }]),
    /1 to 1440 minutes/,
  );
  assert.throws(
    () => applyScheduleExceptionsForDate("2026-11-29", [], [
      { id: "skip", kind: "skip", sourceDate: "2026-11-29", scheduleEntryId: "a", reason: "سبب" },
      { id: "move", kind: "move", sourceDate: "2026-11-29", targetDate: "2026-11-30",
        scheduleEntryId: "a", subscriberId: "s", subscriberName: "مشترك",
        branchId: null, plannedMinutes: 30, reason: "سبب آخر" },
    ]),
    /Only one exception/,
  );
});

test("rejects a move that would duplicate the same subscriber on the target date", () => {
  const moved = {
    id: "move-a",
    kind: "move",
    sourceDate: "2026-11-28",
    targetDate: "2026-11-29",
    scheduleEntryId: "weekly-a",
    subscriberId: "subscriber-a",
    subscriberName: "المشترك أ",
    branchId: "branch-a",
    plannedMinutes: 30,
    reason: "نقل موعد",
  };
  assert.throws(
    () => applyScheduleExceptionsForDate(
      "2026-11-29",
      [entry("another-entry", "subscriber-a", 0)],
      [moved],
    ),
    /already has a schedule entry/,
  );
});
