-- OPT-IN INSTALLATION ONLY.
-- Run this script in the Supabase SQL editor as postgres after:
--   1) confirming pg_cron is enabled for the project,
--   2) confirming the project runs Postgres 15.1.1.61 or later, which supports
--      pg_cron intervals in the 1-59 second range,
--   3) applying the timer-worker migration in a reviewed staging environment.
-- Do not run this script against production without an explicit release decision.
--
-- The job executes as the role that schedules it. Run as postgres so the
-- worker's session_user guard accepts it. The worker function revokes EXECUTE
-- from PUBLIC, anon, authenticated and service_role.

SELECT version();
SELECT extversion AS pg_cron_version
FROM pg_catalog.pg_extension
WHERE extname = 'pg_cron';

-- Replace an older job with the same name for this scheduler user.
SELECT cron.unschedule(jobid)
FROM cron.job
WHERE jobname = 'pump-timer-system-worker'
  AND username = current_user;

SELECT cron.schedule(
  'pump-timer-system-worker',
  '1 second',
  'SELECT water_management_private.process_pump_timer_system_jobs(100);'
);

-- Verify the job is installed and owned by postgres.
SELECT jobid, jobname, schedule, username, active, command
FROM cron.job
WHERE jobname = 'pump-timer-system-worker';
