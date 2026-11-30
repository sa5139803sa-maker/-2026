export const COMPLETION_RETRY_DELAY_MS = 15_000;

export function isCompletionRetryDue(lastAttemptAt: number | null, now: number) {
  if (lastAttemptAt === null || !Number.isFinite(lastAttemptAt) || !Number.isFinite(now)) {
    return true;
  }
  return now - lastAttemptAt >= COMPLETION_RETRY_DELAY_MS;
}
