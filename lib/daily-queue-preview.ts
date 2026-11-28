import {
  applyScheduleExceptionsForDate,
  type ScheduleException,
  type ScheduleExceptionEntry,
} from "./schedule-exception-rules.ts";
import { orderDailyQueueByBranch } from "./daily-queue-rules.ts";

/**
 * Preview the deterministic daily order after one-off exceptions have been
 * applied. This is a client/test helper only; server queue generation remains
 * authoritative and must persist the final snapshot transactionally.
 */
export function previewDailyQueueWithExceptions(
  date: string,
  weeklyEntries: readonly ScheduleExceptionEntry[],
  exceptions: readonly ScheduleException[],
): ScheduleExceptionEntry[] {
  const effectiveEntries = applyScheduleExceptionsForDate(date, weeklyEntries, exceptions);
  return orderDailyQueueByBranch(effectiveEntries);
}
