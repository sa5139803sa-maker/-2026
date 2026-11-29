export type ScheduleExceptionEntry = {
  id: string;
  scheduleEntryId: string | null;
  subscriberId: string | null;
  subscriberName: string;
  branchId: string | null;
  plannedMinutes: number;
  sortOrder: number;
  sourceType: "weekly" | "weekly_reassigned" | "additional_registered" | "additional_guest";
};

type ScheduleExceptionBase = {
  id: string;
  reason: string;
};

export type ScheduleException =
  | (ScheduleExceptionBase & {
      kind: "skip";
      sourceDate: string;
      scheduleEntryId: string;
    })
  | (ScheduleExceptionBase & {
      kind: "move";
      sourceDate: string;
      targetDate: string;
      scheduleEntryId: string;
      subscriberId: string;
      subscriberName: string;
      branchId: string | null;
      plannedMinutes: number;
    })
  | (ScheduleExceptionBase & {
      kind: "add";
      targetDate: string;
      sourceType: "additional_registered" | "additional_guest";
      subscriberId: string | null;
      subscriberName: string;
      branchId: string | null;
      plannedMinutes: number;
    })
  | (ScheduleExceptionBase & {
      kind: "adjust";
      date: string;
      scheduleEntryId: string;
      plannedMinutes: number;
    });

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function assertMinutes(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > 1440) {
    throw new RangeError("Exception duration must be an integer from 1 to 1440 minutes.");
  }
}

function assertReason(reason: string): void {
  if (typeof reason !== "string" || reason.trim().length < 2 || reason.trim().length > 240) {
    throw new TypeError("Every schedule exception requires a reason from 2 to 240 characters.");
  }
}

function assertSnapshot(name: string, branchId: string | null): void {
  if (typeof name !== "string" || name.trim().length < 2 || name.trim().length > 120) {
    throw new TypeError("Exception subscriber name must be from 2 to 120 characters.");
  }
  if (branchId !== null && (typeof branchId !== "string" || branchId.trim().length === 0)) {
    throw new TypeError("Exception branch ID must be a non-empty string or null.");
  }
}

function validateExceptions(exceptions: readonly ScheduleException[]): void {
  const ids = new Set<string>();
  const affectedEntries = new Set<string>();

  for (const exception of exceptions) {
    if (!exception.id.trim() || ids.has(exception.id)) {
      throw new TypeError("Schedule exception IDs must be non-empty and unique.");
    }
    ids.add(exception.id);
    assertReason(exception.reason);

    const dates = exception.kind === "skip"
      ? [exception.sourceDate]
      : exception.kind === "move"
        ? [exception.sourceDate, exception.targetDate]
        : exception.kind === "adjust"
          ? [exception.date]
          : [exception.targetDate];

    if (dates.some((date) => !isCalendarDate(date))) {
      throw new TypeError("Schedule exception dates must use a valid YYYY-MM-DD calendar date.");
    }

    if (exception.kind === "skip" || exception.kind === "move" || exception.kind === "adjust") {
      if (!exception.scheduleEntryId.trim()) {
        throw new TypeError("A schedule entry ID is required for this exception.");
      }
      const sourceDate = exception.kind === "adjust" ? exception.date : exception.sourceDate;
      const key = sourceDate + ":" + exception.scheduleEntryId;
      if (affectedEntries.has(key)) {
        throw new TypeError("Only one exception may change a schedule entry on the same source date.");
      }
      affectedEntries.add(key);
    }

    if (exception.kind === "move") {
      if (exception.sourceDate === exception.targetDate) {
        throw new TypeError("A moved schedule entry must target a different date.");
      }
      if (!exception.subscriberId.trim()) {
        throw new TypeError("A registered subscriber is required when moving a weekly schedule entry.");
      }
      assertSnapshot(exception.subscriberName, exception.branchId);
      assertMinutes(exception.plannedMinutes);
    }

    if (exception.kind === "add") {
      assertSnapshot(exception.subscriberName, exception.branchId);
      assertMinutes(exception.plannedMinutes);
      if (exception.sourceType === "additional_registered" && !exception.subscriberId?.trim()) {
        throw new TypeError("A registered additional session requires a subscriber ID.");
      }
      if (exception.sourceType === "additional_guest" && exception.subscriberId !== null) {
        throw new TypeError("A guest additional session cannot contain a registered subscriber ID.");
      }
    }

    if (exception.kind === "adjust") assertMinutes(exception.plannedMinutes);
  }
}

/**
 * Applies one-date exceptions to a snapshot of that date's recurring schedule.
 * The weekly template is never mutated. Move exceptions remove the source item
 * on sourceDate and add its immutable snapshot on targetDate.
 *
 * Persistence, authorization, exception creation, and audit events belong to
 * the database/RPC layer; this function is deterministic domain logic only.
 */
export function applyScheduleExceptionsForDate(
  date: string,
  baseEntries: readonly ScheduleExceptionEntry[],
  exceptions: readonly ScheduleException[],
): ScheduleExceptionEntry[] {
  if (!isCalendarDate(date)) {
    throw new TypeError("The target date must be a valid YYYY-MM-DD calendar date.");
  }
  validateExceptions(exceptions);

  const seenEntryIds = new Set<string>();
  for (const entry of baseEntries) {
    if (!entry.id.trim() || seenEntryIds.has(entry.id)) {
      throw new TypeError("Base schedule entry IDs must be non-empty and unique.");
    }
    seenEntryIds.add(entry.id);
    assertMinutes(entry.plannedMinutes);
    if (!Number.isSafeInteger(entry.sortOrder) || entry.sortOrder < 0) {
      throw new RangeError("Base schedule sort order must be a non-negative safe integer.");
    }
  }

  const removals = new Set<string>();
  const adjustments = new Map<string, number>();
  const additions: ScheduleExceptionEntry[] = [];

  for (const exception of exceptions) {
    if (exception.kind === "skip" && exception.sourceDate === date) {
      removals.add(exception.scheduleEntryId);
    } else if (exception.kind === "move") {
      if (exception.sourceDate === date) removals.add(exception.scheduleEntryId);
      if (exception.targetDate === date) {
        additions.push({
          id: exception.id,
          scheduleEntryId: exception.scheduleEntryId,
          subscriberId: exception.subscriberId,
          subscriberName: exception.subscriberName.trim(),
          branchId: exception.branchId,
          plannedMinutes: exception.plannedMinutes,
          sortOrder: 0,
          sourceType: "weekly_reassigned",
        });
      }
    } else if (exception.kind === "adjust" && exception.date === date) {
      adjustments.set(exception.scheduleEntryId, exception.plannedMinutes);
    } else if (exception.kind === "add" && exception.targetDate === date) {
      additions.push({
        id: exception.id,
        scheduleEntryId: null,
        subscriberId: exception.subscriberId,
        subscriberName: exception.subscriberName.trim(),
        branchId: exception.branchId,
        plannedMinutes: exception.plannedMinutes,
        sortOrder: 0,
        sourceType: exception.sourceType,
      });
    }
  }

  for (const entryId of removals) {
    if (!baseEntries.some((entry) => entry.id === entryId)) {
      throw new Error("A skip or move exception references an entry that is not in the source day's schedule.");
    }
  }

  const result = baseEntries
    .filter((entry) => !removals.has(entry.id))
    .map((entry) => ({
      ...entry,
      plannedMinutes: adjustments.get(entry.id) ?? entry.plannedMinutes,
    }));

  const existingSubscribers = new Set(
    result.filter((entry) => entry.subscriberId !== null).map((entry) => entry.subscriberId),
  );
  for (const addition of additions) {
    if (addition.sourceType === "weekly_reassigned" && addition.subscriberId
        && existingSubscribers.has(addition.subscriberId)) {
      throw new Error("A moved subscriber already has a schedule entry on the target date.");
    }
    if (addition.sourceType === "weekly_reassigned" && addition.subscriberId) {
      existingSubscribers.add(addition.subscriberId);
    }
  }

  let nextOrder = result.reduce((max, entry) => Math.max(max, entry.sortOrder), -1) + 1;
  for (const addition of additions) {
    result.push({ ...addition, sortOrder: nextOrder++ });
  }

  return result.sort((left, right) => left.sortOrder - right.sortOrder || left.id.localeCompare(right.id));
}
