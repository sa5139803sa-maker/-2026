export const MINUTE_WARNING_THRESHOLD_SECONDS = 60;
export const MINUTE_WARNING_WINDOW_SECONDS = 5;

// Start the unified sound two seconds before the expected fill end. Its
// five-second audio carries through the three-second queue transition.
export const HANDOVER_WARNING_WINDOW_MS = 2_000;
export const QUEUE_TRANSITION_DELAY_MS = 3_000;
export const HANDOVER_ALERT_DURATION_MS =
  HANDOVER_WARNING_WINDOW_MS + QUEUE_TRANSITION_DELAY_MS;

export type OperationNotificationSchedule = {
  endAt: number;
  minuteWarningAt: number | null;
  handoverAlertAt: number | null;
};

export function shouldTriggerMinuteWarning(remainingSeconds: number, alreadyTriggered: boolean): boolean {
  return (
    !alreadyTriggered
    && Number.isFinite(remainingSeconds)
    && remainingSeconds <= MINUTE_WARNING_THRESHOLD_SECONDS
    && remainingSeconds > MINUTE_WARNING_THRESHOLD_SECONDS - MINUTE_WARNING_WINDOW_SECONDS
  );
}

export function getOperationNotificationSchedule(
  startedAt: string,
  plannedMinutes: number,
  pausedSeconds: number,
  nowEpochMs: number,
): OperationNotificationSchedule | null {
  const startedAtMs = Date.parse(startedAt);
  if (!Number.isFinite(startedAtMs) || !Number.isInteger(plannedMinutes) || plannedMinutes < 1
      || !Number.isFinite(pausedSeconds) || pausedSeconds < 0 || !Number.isFinite(nowEpochMs)) {
    return null;
  }
  const endAt = startedAtMs + plannedMinutes * 60_000 + pausedSeconds * 1000;
  if (!Number.isFinite(endAt)) return null;
  const minuteWarningAt = endAt - MINUTE_WARNING_THRESHOLD_SECONDS * 1000;
  const handoverAlertAt = endAt - HANDOVER_WARNING_WINDOW_MS;
  return {
    endAt,
    minuteWarningAt: minuteWarningAt > nowEpochMs ? minuteWarningAt : null,
    handoverAlertAt: handoverAlertAt > nowEpochMs ? handoverAlertAt : null,
  };
}

export type PersistentTimerOperation = {
  id: string;
  status: "running" | "paused" | "completed";
  started_at: string;
  paused_at: string | null;
  planned_minutes: number;
  paused_seconds: number;
};

export type PersistentTimerSnapshot =
  | { mode: "running"; operationId: string; endAtEpochMs: number }
  | { mode: "paused"; operationId: string; remainingMs: number };

export function getPersistentTimerSnapshot(
  operation: PersistentTimerOperation,
  nowEpochMs: number,
): PersistentTimerSnapshot | null {
  const startedAtMs = Date.parse(operation.started_at);
  if (
    !operation.id
    || !Number.isFinite(startedAtMs)
    || !Number.isInteger(operation.planned_minutes)
    || operation.planned_minutes < 1
    || !Number.isInteger(operation.paused_seconds)
    || operation.paused_seconds < 0
    || !Number.isFinite(nowEpochMs)
  ) return null;

  if (operation.status === "running") {
    const endAtEpochMs =
      startedAtMs + operation.planned_minutes * 60_000 + operation.paused_seconds * 1000;
    if (!Number.isFinite(endAtEpochMs)) return null;
    return { mode: "running", operationId: operation.id, endAtEpochMs };
  }

  if (operation.status === "paused") {
    if (!operation.paused_at) return null;
    const pausedAtMs = Date.parse(operation.paused_at);
    if (!Number.isFinite(pausedAtMs) || pausedAtMs < startedAtMs) return null;
    const elapsedBeforePauseSeconds = Math.max(
      0,
      Math.floor((pausedAtMs - startedAtMs) / 1000) - operation.paused_seconds,
    );
    const remainingMs = Math.max(
      0,
      operation.planned_minutes * 60_000 - elapsedBeforePauseSeconds * 1000,
    );
    return { mode: "paused", operationId: operation.id, remainingMs };
  }
  return null;
}
