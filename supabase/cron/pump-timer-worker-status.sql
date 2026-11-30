-- READ-ONLY health inspection for the pump timer worker.
-- Run as postgres after the migration and opt-in cron schedule are installed.

-- Verify scheduler identity, cadence, and latest execution outcomes.
SELECT
  j.jobid,
  j.jobname,
  j.schedule,
  j.username,
  j.active,
  r.status AS latest_status,
  r.start_time AS latest_started_at,
  r.end_time AS latest_ended_at,
  r.return_message AS latest_result
FROM cron.job j
LEFT JOIN LATERAL (
  SELECT d.status, d.start_time, d.end_time, d.return_message
  FROM cron.job_run_details d
  WHERE d.jobid = j.jobid
  ORDER BY d.start_time DESC
  LIMIT 1
) r ON true
WHERE j.jobname = 'pump-timer-system-worker'
ORDER BY j.jobid;

-- Show recent worker history, including PostgreSQL error messages.
SELECT
  runid,
  status,
  start_time,
  end_time,
  return_message
FROM cron.job_run_details
WHERE jobid IN (
  SELECT jobid
  FROM cron.job
  WHERE jobname = 'pump-timer-system-worker'
)
ORDER BY start_time DESC
LIMIT 25;

-- Read-only backlog checks. Any positive due count should be investigated
-- together with the latest worker return messages above.
SELECT
  (
    SELECT count(*)
    FROM public.pump_operations op
    WHERE op.status = 'running'
      AND op.started_at
        + interval '1 minute' * op.planned_minutes
        + interval '1 second' * op.paused_seconds
        <= clock_timestamp()
  ) AS expired_running_operations,
  (
    SELECT count(*)
    FROM public.daily_queues q
    WHERE q.status = 'running'
      AND q.auto_advance_token IS NOT NULL
      AND q.auto_advance_at <= clock_timestamp()
      AND q.auto_advance_cancelled_at IS NULL
  ) AS due_queue_handover_tokens;
