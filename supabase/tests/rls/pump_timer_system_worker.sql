-- API roles may not execute the worker; postgres retains the only grant.
DO $timer_worker_acl$
BEGIN
  IF pg_catalog.has_function_privilege(
       'anon', 'water_management_private.process_pump_timer_system_jobs(integer)', 'EXECUTE'
     )
     OR pg_catalog.has_function_privilege(
       'authenticated', 'water_management_private.process_pump_timer_system_jobs(integer)', 'EXECUTE'
     )
     OR pg_catalog.has_function_privilege(
       'service_role', 'water_management_private.process_pump_timer_system_jobs(integer)', 'EXECUTE'
     )
     OR NOT pg_catalog.has_function_privilege(
       'postgres', 'water_management_private.process_pump_timer_system_jobs(integer)', 'EXECUTE'
     ) THEN
    RAISE EXCEPTION 'Timer worker execute privilege is not restricted to postgres';
  END IF;
END;
$timer_worker_acl$;

-- Exercise the trusted database timer worker in the same rollback-only
-- transaction as the tenant-isolation suite. The fixture deliberately uses the
-- next local day so the already-exercised current-day queue remains untouched.

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000001', true);

DO $create_system_worker_queue$
DECLARE
  v_today date := (clock_timestamp() AT TIME ZONE 'Asia/Hebron')::date;
  v_queue_id uuid;
  v_item_count integer;
BEGIN
  v_queue_id := public.generate_daily_queue(
    '20000000-0000-4000-8000-000000000001',
    v_today + 1
  );

  SELECT count(*)::integer INTO v_item_count
  FROM public.queue_items
  WHERE daily_queue_id = v_queue_id
    AND status = 'queued';

  IF v_item_count <> 1 THEN
    RAISE EXCEPTION 'Expected one generated weekly item for the next local day, found %', v_item_count;
  END IF;

  PERFORM set_config('test.system_worker_queue_id', v_queue_id::text, true);
END;
$create_system_worker_queue$;
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true);
SELECT set_config('request.jwt.claims', '', true);

-- Add a second manager-created guest item as the fixture owner. Its queue
-- trigger leaves it unassigned; the test explicitly snapshots the operator so
-- the worker must validate the responsible operator before automatic start.
DO $prepare_system_worker_queue$
DECLARE
  v_queue_id uuid := current_setting('test.system_worker_queue_id')::uuid;
  v_item_id uuid;
  v_unassigned_item_id uuid;
  v_operator_id uuid;
  v_queue public.daily_queues%ROWTYPE;
BEGIN
  SELECT q.* INTO v_queue
  FROM public.daily_queues q
  WHERE q.id = v_queue_id
  FOR UPDATE;

  SELECT qi.assigned_operator_id INTO v_operator_id
  FROM public.queue_items qi
  WHERE qi.daily_queue_id = v_queue.id
    AND qi.status = 'queued'
  ORDER BY qi.sort_order, qi.id
  LIMIT 1;

  IF v_operator_id IS NULL THEN
    RAISE EXCEPTION 'Worker fixture requires a first queued item with an assigned operator';
  END IF;
  PERFORM set_config('test.system_worker_operator_id', v_operator_id::text, true);

  INSERT INTO public.queue_items (
    daily_queue_id, organization_id, pump_id, source_type,
    subscriber_id, subscriber_name_snapshot, branch_id, branch_name_snapshot,
    planned_minutes, sort_order
  )
  SELECT
    v_queue.id, v_queue.organization_id, v_queue.pump_id, 'emergency',
    NULL, 'مستفيد طارئ لاختبار المؤقت', NULL, NULL,
    1, COALESCE(max(qi.sort_order), -1) + 1
  FROM public.queue_items qi
  WHERE qi.daily_queue_id = v_queue.id
  RETURNING id INTO v_item_id;

  UPDATE public.queue_items
  SET assigned_operator_id = v_operator_id
  WHERE id = v_item_id;

  INSERT INTO public.queue_items (
    daily_queue_id, organization_id, pump_id, source_type,
    subscriber_id, subscriber_name_snapshot, branch_id, branch_name_snapshot,
    planned_minutes, sort_order
  )
  SELECT
    v_queue.id, v_queue.organization_id, v_queue.pump_id, 'emergency',
    NULL, 'مستفيد طارئ بلا تعيين لاختبار الأمان', NULL, NULL,
    1, COALESCE(max(qi.sort_order), -1) + 1
  FROM public.queue_items qi
  WHERE qi.daily_queue_id = v_queue.id
  RETURNING id INTO v_unassigned_item_id;

  SELECT qi.id INTO v_item_id
  FROM public.queue_items qi
  WHERE qi.daily_queue_id = v_queue.id
    AND qi.status = 'queued'
  ORDER BY qi.sort_order, qi.id
  LIMIT 1;

  PERFORM set_config('test.system_worker_unassigned_item_id', v_unassigned_item_id::text, true);

  UPDATE public.daily_queues
  SET status = 'running',
      started_at = clock_timestamp(),
      auto_advance_queue_item_id = v_item_id,
      auto_advance_at = clock_timestamp() - interval '1 second',
      auto_advance_token = gen_random_uuid(),
      auto_advance_cancelled_at = NULL,
      queue_version = queue_version + 1,
      updated_at = clock_timestamp()
  WHERE id = v_queue.id;
END;
$prepare_system_worker_queue$;

-- Seed a genuine, completed guest operation with an active power-source
-- selection. Automatic start must reuse a proven source; it must never guess.
SET LOCAL ROLE authenticated;
SELECT set_config(
  'request.jwt.claim.sub',
  current_setting('test.system_worker_operator_id'),
  true
);
DO $seed_previous_completed_power_source$
DECLARE
  v_source_id uuid;
  v_operation public.pump_operations%ROWTYPE;
BEGIN
  SELECT ps.id INTO v_source_id
  FROM public.pump_power_sources ps
  WHERE ps.organization_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    AND ps.pump_id = '20000000-0000-4000-8000-000000000001'
    AND ps.name = 'طاقة شمسية – مزود 1'
    AND ps.is_active;

  IF v_source_id IS NULL THEN
    RAISE EXCEPTION 'Worker fixture requires an active default power source';
  END IF;

  v_operation := public.start_pump_operation(
    '20000000-0000-4000-8000-000000000001',
    NULL,
    'تشغيل تمهيدي لتثبيت مصدر الكهرباء',
    1,
    v_source_id
  );
  v_operation := public.complete_pump_operation(v_operation.id);

  IF v_operation.status <> 'completed'
     OR v_operation.last_power_source_id IS DISTINCT FROM v_source_id
     OR v_operation.current_power_source_id IS NOT NULL THEN
    RAISE EXCEPTION 'Completed seed operation did not preserve its last active power source';
  END IF;

  PERFORM set_config('test.system_worker_seed_operation_id', v_operation.id::text, true);
  PERFORM set_config('test.system_worker_power_source_id', v_source_id::text, true);
END;
$seed_previous_completed_power_source$;
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true);
SELECT set_config('request.jwt.claims', '', true);

-- API roles must not execute the postgres-owned worker, even if they know its
-- name or attempt to set the internal actor marker themselves.
SET LOCAL ROLE authenticated;
DO $reject_api_worker_execution$
BEGIN
  PERFORM set_config('water_management.pump_timer_system_actor', 'pump_timer_worker', true);
  BEGIN
    PERFORM water_management_private.process_pump_timer_system_jobs(10);
    RAISE EXCEPTION 'Authenticated role unexpectedly executed the system timer worker';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END;
$reject_api_worker_execution$;
RESET ROLE;

-- NULL actor ids must be rejected unless the private worker marker is set.
-- This test deliberately calls the private append helpers from postgres with no
-- marker, proving that a missing custom GUC does not evaluate as an allowed NULL.
RESET water_management.pump_timer_system_actor;
DO $null_system_actor_without_marker_denied$
DECLARE
  v_rejected boolean := false;
BEGIN
  BEGIN
    PERFORM water_management_private.append_queue_item_event(
      current_setting('test.system_worker_queue_id')::uuid,
      NULL,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      '20000000-0000-4000-8000-000000000001',
      'queue_closed',
      NULL,
      NULL,
      '{}'::jsonb
    );
  EXCEPTION WHEN insufficient_privilege THEN
    v_rejected := true;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'Queue event helper accepted a NULL actor without the trusted system marker';
  END IF;

  v_rejected := false;
  BEGIN
    PERFORM water_management_private.append_weekly_entitlement_event(
      NULL, NULL, NULL, 'minutes_consumed', 1, NULL, NULL, NULL, NULL, '{}'::jsonb
    );
  EXCEPTION WHEN insufficient_privilege THEN
    v_rejected := true;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'Weekly entitlement helper accepted a NULL actor without the trusted system marker';
  END IF;
END;
$null_system_actor_without_marker_denied$;

-- Simulate a real cron session: no PostgREST JWT identity is present.
SELECT set_config('request.jwt.claim.sub', '', true);
SELECT set_config('request.jwt.claims', '', true);

DO $system_worker_starts_first_item$
DECLARE
  v_result jsonb;
  v_queue_id uuid := current_setting('test.system_worker_queue_id')::uuid;
  v_operation_id uuid;
  v_item_id uuid;
  v_actor_id uuid;
BEGIN
  v_result := water_management_private.process_pump_timer_system_jobs(10);
  IF (v_result->>'started')::integer <> 1 THEN
    RAISE EXCEPTION 'System worker did not start exactly one due item: %', v_result;
  END IF;

  SELECT qi.id, qi.operation_id
  INTO v_item_id, v_operation_id
  FROM public.queue_items qi
  WHERE qi.daily_queue_id = v_queue_id
    AND qi.status = 'running';

  IF v_operation_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.pump_operations op
    WHERE op.id = v_operation_id
      AND op.status = 'running'
      AND op.operator_id = current_setting('test.system_worker_operator_id')::uuid
      AND op.current_power_source_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'System-started operation has incorrect state, operator ownership, or power source';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.pump_operation_events e
    WHERE e.operation_id = v_operation_id
      AND e.event_type = 'started'
      AND e.actor_type = 'system'
      AND e.actor_id IS NULL
      AND e.actor_label = 'pump_timer_worker'
  ) OR NOT EXISTS (
    SELECT 1 FROM public.pump_operation_power_segments s
    WHERE s.operation_id = v_operation_id
      AND s.actor_type = 'system'
      AND s.actor_id IS NULL
      AND s.actor_label = 'pump_timer_worker'
      AND s.ended_at IS NULL
  ) OR NOT EXISTS (
    SELECT 1 FROM public.queue_item_events e
    WHERE e.daily_queue_id = v_queue_id
      AND e.queue_item_id = v_item_id
      AND e.event_type = 'started'
      AND e.actor_type = 'system'
      AND e.actor_id IS NULL
      AND e.actor_label = 'pump_timer_worker'
  ) THEN
    RAISE EXCEPTION 'System start did not write truthful system audit events';
  END IF;

  PERFORM set_config('test.system_worker_first_operation_id', v_operation_id::text, true);
END;
$system_worker_starts_first_item$;

-- Move the stored start time past its target to test server-side expiry without
-- sleeping through a production-length filling session.
UPDATE public.pump_operations
SET started_at = clock_timestamp() - make_interval(mins => planned_minutes) - interval '1 second'
WHERE id = current_setting('test.system_worker_first_operation_id')::uuid;

DO $system_worker_completes_and_schedules$
DECLARE
  v_result jsonb;
  v_queue_id uuid := current_setting('test.system_worker_queue_id')::uuid;
  v_operation_id uuid := current_setting('test.system_worker_first_operation_id')::uuid;
  v_next_item_id uuid;
  v_expected_handover_at timestamptz;
  v_actual_handover_at timestamptz;
BEGIN
  v_result := water_management_private.process_pump_timer_system_jobs(10);
  IF (v_result->>'completed')::integer <> 1 THEN
    RAISE EXCEPTION 'System worker did not complete exactly one expired operation: %', v_result;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.pump_operations op
    WHERE op.id = v_operation_id
      AND op.status = 'completed'
      AND op.ended_at IS NOT NULL
      AND op.actual_seconds IS NOT NULL
  ) OR NOT EXISTS (
    SELECT 1 FROM public.pump_operation_power_segments s
    WHERE s.operation_id = v_operation_id
      AND s.ended_at IS NOT NULL
  ) OR NOT EXISTS (
    SELECT 1 FROM public.pump_operation_events e
    WHERE e.operation_id = v_operation_id
      AND e.event_type = 'completed'
      AND e.actor_type = 'system'
      AND e.actor_id IS NULL
      AND e.actor_label = 'pump_timer_worker'
  ) OR NOT EXISTS (
    SELECT 1 FROM public.weekly_entitlement_events e
    JOIN public.queue_items qi
      ON qi.weekly_entitlement_allocation_id = e.allocation_id
    WHERE qi.operation_id = v_operation_id
      AND e.event_type = 'minutes_consumed'
      AND e.actor_type = 'system'
      AND e.actor_id IS NULL
      AND e.actor_label = 'pump_timer_worker'
  ) THEN
    RAISE EXCEPTION 'System completion failed to close operation/power segment or consume weekly minutes with system audit';
  END IF;

  SELECT op.started_at
    + interval '1 minute' * op.planned_minutes
    + interval '1 second' * op.paused_seconds
    + interval '3 seconds'
  INTO v_expected_handover_at
  FROM public.pump_operations op
  WHERE op.id = v_operation_id;

  SELECT auto_advance_queue_item_id, auto_advance_at
  INTO v_next_item_id, v_actual_handover_at
  FROM public.daily_queues
  WHERE id = v_queue_id
    AND auto_advance_at > clock_timestamp()
    AND auto_advance_at <= clock_timestamp() + interval '3 seconds'
    AND auto_advance_token IS NOT NULL;

  IF v_actual_handover_at IS DISTINCT FROM v_expected_handover_at THEN
    RAISE EXCEPTION 'Server handover deadline must equal the persisted timer end plus three seconds (expected %, got %)',
      v_expected_handover_at, v_actual_handover_at;
  END IF;

  IF v_next_item_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.queue_item_events e
    WHERE e.daily_queue_id = v_queue_id
      AND e.event_type = 'auto_advance_scheduled'
      AND e.actor_type = 'system'
      AND e.actor_id IS NULL
      AND e.actor_label = 'pump_timer_worker'
  ) THEN
    RAISE EXCEPTION 'System completion did not persist the three-second queue handover token';
  END IF;

  PERFORM set_config('test.system_worker_second_item_id', v_next_item_id::text, true);
END;
$system_worker_completes_and_schedules$;

-- The responsible operator can read system lifecycle events for their
-- assigned item, but the event remains explicitly attributable to the worker.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', current_setting('test.system_worker_operator_id'), true);
DO $operator_reads_system_worker_events$
DECLARE
  v_queue_id uuid := current_setting('test.system_worker_queue_id')::uuid;
  v_operation_id uuid := current_setting('test.system_worker_first_operation_id')::uuid;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.queue_item_events e
    WHERE e.daily_queue_id = v_queue_id
      AND e.event_type = 'started'
      AND e.actor_type = 'system'
      AND e.actor_id IS NULL
      AND EXISTS (
        SELECT 1 FROM public.queue_items qi
        WHERE qi.id = e.queue_item_id
          AND qi.assigned_operator_id = current_setting('test.system_worker_operator_id')::uuid
      )
  ) OR NOT EXISTS (
    SELECT 1 FROM public.pump_operation_events e
    WHERE e.operation_id = v_operation_id
      AND e.actor_type = 'system'
      AND e.actor_id IS NULL
  ) THEN
    RAISE EXCEPTION 'Assigned operator cannot read their system-generated timer events';
  END IF;
END;
$operator_reads_system_worker_events$;
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true);
SELECT set_config('request.jwt.claims', '', true);

UPDATE public.daily_queues
SET auto_advance_at = clock_timestamp() - interval '1 second'
WHERE id = current_setting('test.system_worker_queue_id')::uuid;

DO $system_worker_consumes_handover$
DECLARE
  v_result jsonb;
  v_queue_id uuid := current_setting('test.system_worker_queue_id')::uuid;
  v_item_id uuid := current_setting('test.system_worker_second_item_id')::uuid;
BEGIN
  v_result := water_management_private.process_pump_timer_system_jobs(10);
  IF (v_result->>'started')::integer <> 1 OR NOT EXISTS (
    SELECT 1 FROM public.queue_items qi
    WHERE qi.id = v_item_id
      AND qi.daily_queue_id = v_queue_id
      AND qi.status = 'running'
      AND qi.operation_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'System worker did not consume the due one-use auto-advance token: %', v_result;
  END IF;

  PERFORM set_config(
    'test.system_worker_second_operation_id',
    (SELECT qi.operation_id::text FROM public.queue_items qi WHERE qi.id = v_item_id),
    true
  );
END;
$system_worker_consumes_handover$;

UPDATE public.pump_operations
SET started_at = clock_timestamp() - make_interval(mins => planned_minutes) - interval '1 second'
WHERE id = current_setting('test.system_worker_second_operation_id')::uuid;

-- First, the second operation is expired and schedules the next token.
-- Then force only that newly scheduled three-second deadline to be due so the
-- next worker pass exercises the unassigned-operator safety check.
DO $system_worker_blocks_unassigned_item$
DECLARE
  v_result jsonb;
  v_queue_id uuid := current_setting('test.system_worker_queue_id')::uuid;
  v_item_id uuid := current_setting('test.system_worker_unassigned_item_id')::uuid;
BEGIN
  v_result := water_management_private.process_pump_timer_system_jobs(10);
  IF (v_result->>'completed')::integer <> 1 THEN
    RAISE EXCEPTION 'Worker did not complete the second expired operation before checking the next item: %', v_result;
  END IF;

  UPDATE public.daily_queues
  SET auto_advance_at = clock_timestamp() - interval '1 second'
  WHERE id = v_queue_id;

  v_result := water_management_private.process_pump_timer_system_jobs(10);
  IF (v_result->>'blocked')::integer <> 1
     OR (v_result->>'started')::integer <> 0
     OR NOT EXISTS (
       SELECT 1 FROM public.queue_items qi
       WHERE qi.id = v_item_id
         AND qi.status = 'queued'
         AND qi.operation_id IS NULL
         AND qi.assigned_operator_id IS NULL
     )
     OR NOT EXISTS (
       SELECT 1 FROM public.daily_queues q
       WHERE q.id = v_queue_id
         AND q.auto_advance_token IS NULL
         AND q.auto_advance_at IS NULL
         AND q.auto_advance_cancelled_at IS NOT NULL
     )
     OR NOT EXISTS (
       SELECT 1 FROM public.queue_item_events e
       WHERE e.daily_queue_id = v_queue_id
         AND e.queue_item_id = v_item_id
         AND e.event_type = 'auto_advance_cancelled'
         AND e.actor_type = 'system'
         AND e.actor_id IS NULL
         AND e.actor_label = 'pump_timer_worker'
     ) THEN
    RAISE EXCEPTION 'Worker must safely cancel auto-start when a guest has no responsible operator: %', v_result;
  END IF;
END;
$system_worker_blocks_unassigned_item$;

-- After an explicit manager assignment, a new one-use token may safely start
-- the item. This models the manual correction path without bypassing the worker.
DO $system_worker_rearms_after_assignment$
DECLARE
  v_queue_id uuid := current_setting('test.system_worker_queue_id')::uuid;
  v_item_id uuid := current_setting('test.system_worker_unassigned_item_id')::uuid;
BEGIN
  UPDATE public.queue_items
  SET assigned_operator_id = current_setting('test.system_worker_operator_id')::uuid
  WHERE id = v_item_id
    AND status = 'queued';

  UPDATE public.daily_queues
  SET auto_advance_queue_item_id = v_item_id,
      auto_advance_at = clock_timestamp() - interval '1 second',
      auto_advance_token = gen_random_uuid(),
      auto_advance_cancelled_at = NULL,
      queue_version = queue_version + 1,
      updated_at = clock_timestamp()
  WHERE id = v_queue_id;
END;
$system_worker_rearms_after_assignment$;

DO $system_worker_starts_reassigned_item$
DECLARE
  v_result jsonb;
  v_item_id uuid := current_setting('test.system_worker_unassigned_item_id')::uuid;
  v_operation_id uuid;
BEGIN
  v_result := water_management_private.process_pump_timer_system_jobs(10);
  IF (v_result->>'started')::integer <> 1 THEN
    RAISE EXCEPTION 'Worker did not start the explicitly assigned item: %', v_result;
  END IF;

  SELECT operation_id INTO v_operation_id
  FROM public.queue_items
  WHERE id = v_item_id
    AND status = 'running';

  IF v_operation_id IS NULL THEN
    RAISE EXCEPTION 'Explicitly reassigned item has no running operation';
  END IF;

  PERFORM set_config('test.system_worker_final_operation_id', v_operation_id::text, true);
END;
$system_worker_starts_reassigned_item$;

UPDATE public.pump_operations
SET started_at = clock_timestamp() - make_interval(mins => planned_minutes) - interval '1 second'
WHERE id = current_setting('test.system_worker_final_operation_id')::uuid;

DO $system_worker_closes_queue$
DECLARE
  v_result jsonb;
  v_queue_id uuid := current_setting('test.system_worker_queue_id')::uuid;
  v_operation_id uuid := current_setting('test.system_worker_final_operation_id')::uuid;
BEGIN
  v_result := water_management_private.process_pump_timer_system_jobs(10);
  IF (v_result->>'completed')::integer <> 1 OR NOT EXISTS (
    SELECT 1 FROM public.daily_queues q
    WHERE q.id = v_queue_id
      AND q.status = 'closed'
      AND q.closed_at IS NOT NULL
      AND q.auto_advance_token IS NULL
      AND q.auto_advance_at IS NULL
  ) THEN
    RAISE EXCEPTION 'System worker failed to complete the final item and close the queue: %', v_result;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.queue_item_events e
    WHERE e.daily_queue_id = v_queue_id
      AND e.event_type = 'queue_closed'
      AND e.actor_type = 'system'
      AND e.actor_id IS NULL
      AND e.actor_label = 'pump_timer_worker'
  ) OR NOT EXISTS (
    SELECT 1 FROM public.pump_operation_events e
    WHERE e.operation_id = v_operation_id
      AND e.event_type = 'completed'
      AND e.actor_type = 'system'
      AND e.actor_id IS NULL
      AND e.actor_label = 'pump_timer_worker'
  ) THEN
    RAISE EXCEPTION 'Final system completion did not append system audit events';
  END IF;
END;
$system_worker_closes_queue$;

-- The responsible operator must be able to read system-generated audit
-- events for their own queue item and operation, without receiving a user actor
-- identity for the trusted worker.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', current_setting('test.system_worker_operator_id'), true);
DO $system_worker_audit_visible_to_responsible_operator$
DECLARE
  v_queue_id uuid := current_setting('test.system_worker_queue_id')::uuid;
  v_item_id uuid := current_setting('test.system_worker_unassigned_item_id')::uuid;
  v_operation_id uuid := current_setting('test.system_worker_final_operation_id')::uuid;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.queue_item_events e
    WHERE e.daily_queue_id = v_queue_id
      AND e.queue_item_id = v_item_id
      AND e.event_type = 'started'
      AND e.actor_type = 'system'
      AND e.actor_id IS NULL
      AND e.actor_label = 'pump_timer_worker'
  ) OR NOT EXISTS (
    SELECT 1 FROM public.pump_operation_events e
    WHERE e.operation_id = v_operation_id
      AND e.event_type = 'completed'
      AND e.actor_type = 'system'
      AND e.actor_id IS NULL
      AND e.actor_label = 'pump_timer_worker'
  ) THEN
    RAISE EXCEPTION 'Responsible operator cannot read the trusted system audit trail for their assigned item';
  END IF;
END;
$system_worker_audit_visible_to_responsible_operator$;

-- A different operator in the same organization must not see the first
-- operator's system-generated event merely because it has actor_type=system.
SELECT set_config(
  'request.jwt.claim.sub',
  CASE current_setting('test.system_worker_operator_id')
    WHEN '10000000-0000-4000-8000-000000000002' THEN '10000000-0000-4000-8000-000000000003'
    ELSE '10000000-0000-4000-8000-000000000002'
  END,
  true
);
DO $system_worker_audit_hidden_from_other_operator$
DECLARE
  v_queue_id uuid := current_setting('test.system_worker_queue_id')::uuid;
  v_item_id uuid := current_setting('test.system_worker_unassigned_item_id')::uuid;
  v_operation_id uuid := current_setting('test.system_worker_final_operation_id')::uuid;
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.queue_item_events e
    WHERE e.daily_queue_id = v_queue_id
      AND e.queue_item_id = v_item_id
      AND e.event_type = 'started'
      AND e.actor_type = 'system'
  ) OR EXISTS (
    SELECT 1 FROM public.pump_operation_events e
    WHERE e.operation_id = v_operation_id
      AND e.event_type = 'completed'
      AND e.actor_type = 'system'
  ) THEN
    RAISE EXCEPTION 'A different operator can read another operator system audit events';
  END IF;
END;
$system_worker_audit_hidden_from_other_operator$;
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true);
SELECT set_config('request.jwt.claims', '', true);

-- The tenant suite deletes this pump immediately after this include. Remove
-- the worker-specific queue and operation graph first so its RESTRICT foreign
-- keys do not make the later pump teardown depend on cascade ordering.
DO $cleanup_system_worker_fixture$
DECLARE
  v_queue_id uuid := current_setting('test.system_worker_queue_id')::uuid;
  v_organization_id uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  v_pump_id uuid := '20000000-0000-4000-8000-000000000001';
BEGIN
  DELETE FROM public.queue_item_events
  WHERE daily_queue_id = v_queue_id;

  DELETE FROM public.queue_items
  WHERE daily_queue_id = v_queue_id;

  DELETE FROM public.daily_queues
  WHERE id = v_queue_id;

  DELETE FROM public.pump_operation_power_segments
  WHERE operation_id IN (
    SELECT op.id FROM public.pump_operations op
    WHERE op.organization_id = v_organization_id
      AND op.pump_id = v_pump_id
  );

  DELETE FROM public.pump_operation_events
  WHERE operation_id IN (
    SELECT op.id FROM public.pump_operations op
    WHERE op.organization_id = v_organization_id
      AND op.pump_id = v_pump_id
  );

  DELETE FROM public.pump_operations
  WHERE organization_id = v_organization_id
    AND pump_id = v_pump_id;

  IF EXISTS (
    SELECT 1 FROM public.queue_items
    WHERE daily_queue_id = v_queue_id
  ) OR EXISTS (
    SELECT 1 FROM public.pump_operations
    WHERE organization_id = v_organization_id
      AND pump_id = v_pump_id
  ) THEN
    RAISE EXCEPTION 'Timer worker fixture cleanup left queue or operation rows behind';
  END IF;
END;
$cleanup_system_worker_fixture$;
