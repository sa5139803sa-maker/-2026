import test from "node:test";
import assert from "node:assert/strict";
import {
  COMPLETION_RETRY_DELAY_MS,
  isCompletionRetryDue,
} from "../../lib/alerts/completion-retry.ts";

test("automatic completion retries after the bounded backoff", () => {
  const attemptedAt = 1_000;
  assert.equal(COMPLETION_RETRY_DELAY_MS, 15_000);
  assert.equal(isCompletionRetryDue(null, attemptedAt), true);
  assert.equal(isCompletionRetryDue(attemptedAt, attemptedAt + 14_999), false);
  assert.equal(isCompletionRetryDue(attemptedAt, attemptedAt + 15_000), true);
  assert.equal(isCompletionRetryDue(attemptedAt, attemptedAt + 60_000), true);
});

test("invalid retry timestamps do not block automatic completion", () => {
  assert.equal(isCompletionRetryDue(Number.NaN, 10_000), true);
  assert.equal(isCompletionRetryDue(10_000, Number.NaN), true);
});
