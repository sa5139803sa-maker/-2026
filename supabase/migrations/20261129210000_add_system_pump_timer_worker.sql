-- Allow trusted database-scheduler work to complete timers and advance queues
-- without impersonating an operator. The worker is callable only by postgres;
-- clients, including service_role, receive no EXECUTE privilege.

-- Preserve a truthful actor identity in every operational ledger touched by
-- automatic completion/start. Existing rows remain actor_type='user'.
ALTER TABLE public.pump_operation_events
  ALTER COLUMN actor_id DROP NOT NULL,
  ADD COLUMN actor_type text NOT NULL DEFAULT 'user',
  ADD COLUMN actor_label text,
  ADD CONSTRAINT pump_operation_events_actor_shape_check CHECK (
    (actor_type = 'user' AND actor_id IS NOT NULL AND actor_label IS NULL)
    OR (actor_type = 'system' AND actor_id IS NULL AND actor_label = 'pump_timer_worker')
  );

ALTER TABLE public.queue_item_events
  ALTER COLUMN actor_id DROP NOT NULL,
  ADD COLUMN actor_type text NOT NULL DEFAULT 'user',
  ADD COLUMN actor_label text,
  ADD CONSTRAINT queue_item_events_actor_shape_check CHECK (
    (actor_type = 'user' AND actor_id IS NOT NULL AND actor_label IS NULL)
    OR (actor_type = 'system' AND actor_id IS NULL AND actor_label = 'pump_timer_worker')
  );

ALTER TABLE public.weekly_entitlement_events
  ALTER COLUMN actor_id DROP NOT NULL,
  ADD COLUMN actor_type text NOT NULL DEFAULT 'user',
  ADD COLUMN actor_label text,
  ADD CONSTRAINT weekly_entitlement_events_actor_shape_check CHECK (
    (actor_type = 'user' AND actor_id IS NOT NULL AND actor_label IS NULL)
    OR (actor_type = 'system' AND actor_id IS NULL AND actor_label = 'pump_timer_worker')
  );

ALTER TABLE public.pump_operation_power_segments
  ALTER COLUMN actor_id DROP NOT NULL,
  ADD COLUMN actor_type text NOT NULL DEFAULT 'user',
  ADD COLUMN actor_label text,
  ADD CONSTRAINT pump_operation_power_segments_actor_shape_check CHECK (
    (actor_type = 'user' AND actor_id IS NOT NULL AND actor_label IS NULL)
    OR (actor_type = 'system' AND actor_id IS NULL AND actor_label = 'pump_timer_worker')
  );

-- The worker runs frequently; keep due-session, due-token, and previous-source
-- lookups index-backed instead of scanning tenant-wide operational history.
-- timestamptz + interval is not immutable across timezone/DST rules,
-- so index the stable running-session start order and evaluate the exact
-- elapsed deadline in the bounded worker query.
CREATE INDEX pump_operations_running_timer_due_idx
  ON public.pump_operations (started_at, id)
  WHERE status = 'running';

CREATE INDEX daily_queues_auto_advance_due_idx
  ON public.daily_queues (auto_advance_at, id)
  WHERE status = 'running'
    AND auto_advance_token IS NOT NULL
    AND auto_advance_cancelled_at IS NULL;

CREATE INDEX pump_operations_latest_completed_power_source_idx
  ON public.pump_operations (organization_id, pump_id, ended_at DESC, started_at DESC)
  WHERE status = 'completed'
    AND last_power_source_id IS NOT NULL;

-- The trigger uses the authenticated user for normal actions. A system actor is
-- accepted only for a postgres database session with the private worker marker.
CREATE OR REPLACE FUNCTION water_management_private.capture_pump_operation_event()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $capture_pump_operation_event_system_actor$
DECLARE
  v_event_type text;
  v_reason text;
  v_actor_id uuid := auth.uid();
  v_actor_type text := 'user';
  v_actor_label text;
  v_sequence bigint;
  v_occurred_at timestamptz := clock_timestamp();
BEGIN
  IF session_user = 'postgres'
     AND current_setting('water_management.pump_timer_system_actor', true) = 'pump_timer_worker' THEN
    v_actor_id := NULL;
    v_actor_type := 'system';
    v_actor_label := 'pump_timer_worker';
  ELSIF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Operation events require an authenticated or trusted system actor'
      USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' THEN
    v_event_type := 'started';
    v_reason := NULL;
  ELSIF OLD.status IS DISTINCT FROM NEW.status THEN
    v_event_type := CASE
      WHEN OLD.status = 'running' AND NEW.status = 'paused' THEN 'paused'
      WHEN OLD.status = 'paused' AND NEW.status = 'running' THEN 'resumed'
      WHEN OLD.status IN ('running', 'paused') AND NEW.status = 'completed' THEN 'completed'
      ELSE NULL
    END;
    v_reason := CASE
      WHEN v_event_type = 'paused' THEN NEW.pause_reason
      WHEN v_event_type IN ('resumed', 'completed') THEN OLD.pause_reason
      ELSE NULL
    END;
  ELSE
    RETURN NEW;
  END IF;

  IF v_event_type IS NULL THEN
    RAISE EXCEPTION 'Unsupported pump operation state transition' USING ERRCODE = '23514';
  END IF;

  SELECT COALESCE(max(event_sequence), 0) + 1
  INTO v_sequence
  FROM public.pump_operation_events
  WHERE operation_id = NEW.id;

  INSERT INTO public.pump_operation_events (
    organization_id, pump_id, operation_id, actor_id, actor_type, actor_label,
    event_type, occurred_at, event_sequence, reason, metadata
  ) VALUES (
    NEW.organization_id, NEW.pump_id, NEW.id, v_actor_id, v_actor_type, v_actor_label,
    v_event_type, v_occurred_at, v_sequence, v_reason,
    jsonb_build_object(
      'from_status', CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.status END,
      'to_status', NEW.status
    )
  );

  RETURN NEW;
END;
$capture_pump_operation_event_system_actor$;
ALTER FUNCTION water_management_private.capture_pump_operation_event() OWNER TO postgres;
REVOKE ALL ON FUNCTION water_management_private.capture_pump_operation_event()
  FROM PUBLIC, anon, authenticated, service_role;

-- Queue event appends accept NULL actor_id only from the same trusted worker
-- session. All ordinary event calls still need and preserve their user actor.
CREATE OR REPLACE FUNCTION water_management_private.append_queue_item_event(
  p_daily_queue_id uuid,
  p_queue_item_id uuid,
  p_organization_id uuid,
  p_pump_id uuid,
  p_event_type text,
  p_actor_id uuid,
  p_reason text,
  p_metadata jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $append_queue_item_event_system_actor$
DECLARE
  v_sequence bigint;
  v_actor_type text := 'user';
  v_actor_label text;
BEGIN
  IF p_actor_id IS NULL THEN
    IF session_user IS DISTINCT FROM 'postgres'
       OR current_setting('water_management.pump_timer_system_actor', true)
          IS DISTINCT FROM 'pump_timer_worker' THEN
      RAISE EXCEPTION 'A NULL queue-event actor is reserved for the trusted timer worker'
        USING ERRCODE = '42501';
    END IF;
    v_actor_type := 'system';
    v_actor_label := 'pump_timer_worker';
  END IF;

  SELECT COALESCE(max(event_sequence), 0) + 1 INTO v_sequence
  FROM public.queue_item_events
  WHERE daily_queue_id = p_daily_queue_id;

  INSERT INTO public.queue_item_events (
    daily_queue_id, queue_item_id, organization_id, pump_id,
    event_sequence, event_type, actor_id, actor_type, actor_label,
    reason, metadata
  ) VALUES (
    p_daily_queue_id, p_queue_item_id, p_organization_id, p_pump_id,
    v_sequence, p_event_type, p_actor_id, v_actor_type, v_actor_label,
    NULLIF(btrim(p_reason), ''), COALESCE(p_metadata, '{}'::jsonb)
  );
END;
$append_queue_item_event_system_actor$;
ALTER FUNCTION water_management_private.append_queue_item_event(
  uuid, uuid, uuid, uuid, text, uuid, text, jsonb
) OWNER TO postgres;
REVOKE ALL ON FUNCTION water_management_private.append_queue_item_event(
  uuid, uuid, uuid, uuid, text, uuid, text, jsonb
) FROM PUBLIC, anon, authenticated, service_role;

-- Weekly entitlement consumption is triggered by queue-item completion. This
-- replacement permits that trigger to record the system actor without forging
-- auth.uid(); normal actor-attributed calls remain unchanged.
CREATE OR REPLACE FUNCTION water_management_private.append_weekly_entitlement_event(
  p_cycle_id uuid,
  p_allocation_id uuid,
  p_related_allocation_id uuid,
  p_event_type text,
  p_minutes integer,
  p_from_date date,
  p_to_date date,
  p_actor_id uuid,
  p_reason text,
  p_metadata jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $append_weekly_entitlement_event_system_actor$
DECLARE
  v_cycle public.weekly_entitlement_cycles%ROWTYPE;
  v_sequence bigint;
  v_actor_type text := 'user';
  v_actor_label text;
BEGIN
  IF p_actor_id IS NULL THEN
    IF session_user IS DISTINCT FROM 'postgres'
       OR current_setting('water_management.pump_timer_system_actor', true)
          IS DISTINCT FROM 'pump_timer_worker' THEN
      RAISE EXCEPTION 'A NULL weekly-event actor is reserved for the trusted timer worker'
        USING ERRCODE = '42501';
    END IF;
    v_actor_type := 'system';
    v_actor_label := 'pump_timer_worker';
  END IF;

  UPDATE public.weekly_entitlement_cycles
  SET last_event_sequence = last_event_sequence + 1
  WHERE id = p_cycle_id
  RETURNING * INTO v_cycle;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Weekly entitlement cycle not found' USING ERRCODE = 'P0002';
  END IF;

  v_sequence := v_cycle.last_event_sequence;

  INSERT INTO public.weekly_entitlement_events (
    weekly_entitlement_cycle_id, allocation_id, related_allocation_id,
    organization_id, pump_id, subscriber_id, event_sequence,
    event_type, minutes, from_date, to_date, actor_id, actor_type, actor_label,
    reason, metadata
  ) VALUES (
    v_cycle.id, p_allocation_id, p_related_allocation_id,
    v_cycle.organization_id, v_cycle.pump_id, v_cycle.subscriber_id, v_sequence,
    p_event_type, p_minutes, p_from_date, p_to_date, p_actor_id, v_actor_type, v_actor_label,
    NULLIF(btrim(p_reason), ''), COALESCE(p_metadata, '{}'::jsonb)
  );
END;
$append_weekly_entitlement_event_system_actor$;
ALTER FUNCTION water_management_private.append_weekly_entitlement_event(
  uuid, uuid, uuid, text, integer, date, date, uuid, text, jsonb
) OWNER TO postgres;
REVOKE ALL ON FUNCTION water_management_private.append_weekly_entitlement_event(
  uuid, uuid, uuid, text, integer, date, date, uuid, text, jsonb
) FROM PUBLIC, anon, authenticated, service_role;

-- Idempotent worker entry point. It closes expired running sessions and
-- consumes the one-use queue token after its persisted three-second deadline.
-- A missing/inactive responsible operator or power source cancels auto-start
-- safely, leaving the waiting item available for a manual, user-confirmed start.
CREATE OR REPLACE FUNCTION water_management_private.process_pump_timer_system_jobs(
  p_limit integer DEFAULT 100
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $process_pump_timer_system_jobs$
DECLARE
  v_candidate record;
  v_queue public.daily_queues%ROWTYPE;
  v_operation public.pump_operations%ROWTYPE;
  v_item public.queue_items%ROWTYPE;
  v_power_source_id uuid;
  v_power_source_name text;
  v_next_item_id uuid;
  v_next_token uuid;
  v_now timestamptz;
  v_scheduled_end_at timestamptz;
  v_block_reason text;
  v_found boolean;
  v_completed integer := 0;
  v_started integer := 0;
  v_blocked integer := 0;
BEGIN
  IF session_user <> 'postgres' THEN
    RAISE EXCEPTION 'Pump timer worker is restricted to the postgres scheduler session'
      USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'Worker batch limit must be between 1 and 500'
      USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('water_management.pump_timer_system_actor', 'pump_timer_worker', true);

  -- Complete expired running operations. Lock order intentionally mirrors the
  -- interactive completion RPC: queue -> operation -> power segment -> item
  -- -> weekly entitlement cycle. SKIP LOCKED makes overlapping cron runs safe.
  FOR v_candidate IN
    SELECT op.id AS operation_id,
           qi.daily_queue_id,
           qi.id AS queue_item_id
    FROM public.pump_operations op
    LEFT JOIN public.queue_items qi
      ON qi.operation_id = op.id
    WHERE op.status = 'running'
      AND op.started_at + interval '1 minute' * op.planned_minutes + interval '1 second' * op.paused_seconds
        <= clock_timestamp()
    ORDER BY (op.started_at + interval '1 minute' * op.planned_minutes + interval '1 second' * op.paused_seconds), op.id
    LIMIT p_limit
  LOOP
    v_queue.id := NULL;
    IF v_candidate.daily_queue_id IS NOT NULL THEN
      SELECT q.* INTO v_queue
      FROM public.daily_queues q
      WHERE q.id = v_candidate.daily_queue_id
      FOR UPDATE SKIP LOCKED;
      IF NOT FOUND THEN
        CONTINUE;
      END IF;
    END IF;

    SELECT op.* INTO v_operation
    FROM public.pump_operations op
    WHERE op.id = v_candidate.operation_id
      FOR UPDATE SKIP LOCKED;
    IF NOT FOUND
       OR v_operation.status <> 'running'
       OR v_operation.started_at + interval '1 minute' * v_operation.planned_minutes + interval '1 second' * v_operation.paused_seconds
         > clock_timestamp() THEN
      CONTINUE;
    END IF;

    v_now := clock_timestamp();
    v_scheduled_end_at := v_operation.started_at
      + interval '1 minute' * v_operation.planned_minutes
      + interval '1 second' * v_operation.paused_seconds;
    UPDATE public.pump_operations op
    SET status = 'completed',
        ended_at = v_now,
        actual_seconds = GREATEST(
          0,
          floor(extract(epoch FROM (v_now - op.started_at)))::integer
          - op.paused_seconds
        ),
        paused_at = NULL,
        pause_reason = NULL,
        current_power_source_id = NULL
    WHERE op.id = v_operation.id
    RETURNING op.* INTO v_operation;

    UPDATE public.pump_operation_power_segments
    SET ended_at = v_now
    WHERE operation_id = v_operation.id
      AND ended_at IS NULL;

    IF v_candidate.daily_queue_id IS NOT NULL THEN
      v_item.id := NULL;
      SELECT qi.* INTO v_item
      FROM public.queue_items qi
      WHERE qi.id = v_candidate.queue_item_id
        AND qi.daily_queue_id = v_candidate.daily_queue_id
        AND qi.operation_id = v_operation.id
      FOR UPDATE;

      IF NOT FOUND OR v_item.status <> 'running' THEN
        RAISE EXCEPTION 'Expired operation % is linked to a queue item that is not running', v_operation.id
          USING ERRCODE = '23514';
      END IF;

      UPDATE public.queue_items
      SET status = 'completed',
          completed_at = v_now
      WHERE id = v_item.id;

      -- This update also consumes weekly entitlement minutes exactly once;
      -- its trigger appends a system-attributed ledger entry in this context.
      PERFORM water_management_private.append_queue_item_event(
          v_candidate.daily_queue_id, v_item.id, v_operation.organization_id,
          v_operation.pump_id, 'completed', NULL, NULL,
          jsonb_build_object(
            'operation_id', v_operation.id,
            'actual_seconds', v_operation.actual_seconds,
            'completed_at', v_now,
            'completion_source', 'pump_timer_worker'
          )
        );

        SELECT qi.id INTO v_next_item_id
        FROM public.queue_items qi
        WHERE qi.daily_queue_id = v_candidate.daily_queue_id
          AND qi.status = 'queued'
        ORDER BY qi.sort_order, qi.id
        LIMIT 1
        FOR UPDATE;

        IF v_next_item_id IS NOT NULL THEN
          v_next_token := gen_random_uuid();
          UPDATE public.daily_queues
          SET status = 'running',
              auto_advance_queue_item_id = v_next_item_id,
              -- Keep the transition deadline aligned with Android's
              -- pre-scheduled sound (endAt - 2s, duration 5s). A delayed
              -- cron tick must not shift the intended handover later.
              auto_advance_at = GREATEST(
                v_now,
                v_scheduled_end_at + interval '3 seconds'
              ),
              auto_advance_token = v_next_token,
              auto_advance_cancelled_at = NULL,
              queue_version = queue_version + 1,
              updated_at = v_now
          WHERE id = v_candidate.daily_queue_id;

          PERFORM water_management_private.append_queue_item_event(
            v_candidate.daily_queue_id, v_next_item_id, v_operation.organization_id,
            v_operation.pump_id, 'auto_advance_scheduled', NULL, NULL,
            jsonb_build_object(
              'auto_advance_at', GREATEST(
                v_now,
                v_scheduled_end_at + interval '3 seconds'
              ),
              'auto_advance_token', v_next_token,
              'completed_operation_id', v_operation.id,
              'completion_source', 'pump_timer_worker'
            )
          );
        ELSE
          UPDATE public.daily_queues
          SET status = 'closed',
              closed_at = v_now,
              auto_advance_queue_item_id = NULL,
              auto_advance_at = NULL,
              auto_advance_token = NULL,
              auto_advance_cancelled_at = NULL,
              queue_version = queue_version + 1,
              updated_at = v_now
          WHERE id = v_candidate.daily_queue_id;

          PERFORM water_management_private.append_queue_item_event(
            v_candidate.daily_queue_id, NULL, v_operation.organization_id,
            v_operation.pump_id, 'queue_closed', NULL, NULL,
            jsonb_build_object(
              'closed_at', v_now,
              'completed_operation_id', v_operation.id,
              'completion_source', 'pump_timer_worker'
            )
          );
        END IF;
    END IF;

    v_completed := v_completed + 1;
  END LOOP;

  -- Consume due queue tokens. A token is a one-use capability stored on the
  -- locked queue row; manual reorder/start/cancel operations serialize on it.
  FOR v_candidate IN
    SELECT q.id AS queue_id
    FROM public.daily_queues q
    WHERE q.status = 'running'
      AND q.auto_advance_token IS NOT NULL
      AND q.auto_advance_at <= clock_timestamp()
      AND q.auto_advance_cancelled_at IS NULL
    ORDER BY q.auto_advance_at, q.id
    LIMIT p_limit
  LOOP
    SELECT q.* INTO v_queue
    FROM public.daily_queues q
    WHERE q.id = v_candidate.queue_id
    FOR UPDATE SKIP LOCKED;
    IF NOT FOUND
       OR v_queue.status <> 'running'
       OR v_queue.auto_advance_token IS NULL
       OR v_queue.auto_advance_at > clock_timestamp()
       OR v_queue.auto_advance_cancelled_at IS NOT NULL THEN
      CONTINUE;
    END IF;

    -- Do not start a second session if another path is still using the pump.
    IF EXISTS (
      SELECT 1 FROM public.pump_operations op
      WHERE op.organization_id = v_queue.organization_id
        AND op.pump_id = v_queue.pump_id
        AND op.status IN ('running', 'paused')
    ) THEN
      CONTINUE;
    END IF;

    v_item.id := NULL;
    SELECT qi.* INTO v_item
    FROM public.queue_items qi
    WHERE qi.id = v_queue.auto_advance_queue_item_id
      AND qi.daily_queue_id = v_queue.id
      AND qi.organization_id = v_queue.organization_id
      AND qi.pump_id = v_queue.pump_id
      AND qi.status = 'queued'
    FOR UPDATE;

    v_block_reason := NULL;
    IF NOT FOUND THEN
      v_block_reason := 'auto_advance_item_missing_or_not_queued';
    ELSE
      SELECT qi.id INTO v_next_item_id
      FROM public.queue_items qi
      WHERE qi.daily_queue_id = v_queue.id
        AND qi.status = 'queued'
      ORDER BY qi.sort_order, qi.id
      LIMIT 1;
      IF v_next_item_id IS DISTINCT FROM v_item.id THEN
        v_block_reason := 'auto_advance_item_is_not_first_queued_item';
      END IF;
    END IF;

    IF v_block_reason IS NULL AND NOT EXISTS (
      SELECT 1 FROM public.pumps p
      WHERE p.id = v_queue.pump_id
        AND p.organization_id = v_queue.organization_id
        AND p.status = 'active'
    ) THEN
      v_block_reason := 'pump_not_active';
    END IF;

    IF v_block_reason IS NULL AND (
      v_item.assigned_operator_id IS NULL
      OR NOT EXISTS (
        SELECT 1
        FROM public.profiles pr
        JOIN public.pump_assignments pa
          ON pa.user_id = pr.id
         AND pa.organization_id = pr.organization_id
         AND pa.pump_id = v_queue.pump_id
         AND pa.assignment_role = 'operator'::public.app_role
        WHERE pr.id = v_item.assigned_operator_id
          AND pr.organization_id = v_queue.organization_id
          AND pr.role = 'operator'::public.app_role
      )
    ) THEN
      v_block_reason := 'responsible_operator_missing_or_not_assigned';
    END IF;

    IF v_block_reason IS NULL AND v_item.subscriber_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM public.subscribers s
         WHERE s.id = v_item.subscriber_id
           AND s.organization_id = v_queue.organization_id
           AND s.pump_id = v_queue.pump_id
           AND s.is_active
           AND s.operator_id = v_item.assigned_operator_id
       ) THEN
      v_block_reason := 'subscriber_inactive_or_reassigned';
    END IF;

    v_power_source_id := NULL;
    v_power_source_name := NULL;
    IF v_block_reason IS NULL THEN
      SELECT op.last_power_source_id INTO v_power_source_id
      FROM public.pump_operations op
      WHERE op.organization_id = v_queue.organization_id
        AND op.pump_id = v_queue.pump_id
        AND op.status = 'completed'
        AND op.last_power_source_id IS NOT NULL
      ORDER BY op.ended_at DESC, op.started_at DESC, op.id
      LIMIT 1;

      SELECT ps.name INTO v_power_source_name
      FROM public.pump_power_sources ps
      WHERE ps.id = v_power_source_id
        AND ps.organization_id = v_queue.organization_id
        AND ps.pump_id = v_queue.pump_id
        AND ps.is_active
      FOR SHARE;

      IF v_power_source_name IS NULL THEN
        v_block_reason := 'no_previous_active_power_source_for_safe_auto_start';
      END IF;
    END IF;

    IF v_block_reason IS NOT NULL THEN
      v_now := clock_timestamp();
      UPDATE public.daily_queues
      SET auto_advance_queue_item_id = NULL,
          auto_advance_at = NULL,
          auto_advance_token = NULL,
          auto_advance_cancelled_at = v_now,
          queue_version = queue_version + 1,
          updated_at = v_now
      WHERE id = v_queue.id;

      PERFORM water_management_private.append_queue_item_event(
        v_queue.id,
        v_item.id,
        v_queue.organization_id, v_queue.pump_id,
        'auto_advance_cancelled', NULL,
        'تعذر بدء التشغيل التلقائي؛ يلزم تدخل المشغّل',
        jsonb_build_object(
          'blocked_reason', v_block_reason,
          'manual_start_required', true,
          'previous_auto_advance_token', v_queue.auto_advance_token,
          'blocked_at', v_now,
          'worker', 'pump_timer_worker'
        )
      );
      v_blocked := v_blocked + 1;
      CONTINUE;
    END IF;

    -- The accountable operator is the subscriber's current assignee (or the
    -- guest item's operator snapshot). The audit actor remains system/null.
    v_now := clock_timestamp();
    v_found := false;
    BEGIN
      INSERT INTO public.pump_operations (
        organization_id, pump_id, subscriber_id, subscriber_name,
        operator_id, operation_date, planned_minutes, status, started_at,
        current_power_source_id, last_power_source_id
      ) VALUES (
        v_queue.organization_id, v_queue.pump_id, v_item.subscriber_id,
        v_item.subscriber_name_snapshot, v_item.assigned_operator_id,
        v_queue.queue_date, v_item.planned_minutes, 'running', v_now,
        v_power_source_id, v_power_source_id
      )
      RETURNING * INTO v_operation;

      INSERT INTO public.pump_operation_power_segments (
        organization_id, pump_id, operation_id, power_source_id,
        source_name_snapshot, actor_id, actor_type, actor_label, started_at
      ) VALUES (
        v_queue.organization_id, v_queue.pump_id, v_operation.id, v_power_source_id,
        v_power_source_name, NULL, 'system', 'pump_timer_worker', v_now
      );

      UPDATE public.queue_items
      SET status = 'running',
          operation_id = v_operation.id,
          started_at = v_now
      WHERE id = v_item.id
        AND daily_queue_id = v_queue.id
        AND status = 'queued';

      UPDATE public.daily_queues
      SET status = 'running',
          started_at = COALESCE(started_at, v_now),
          auto_advance_queue_item_id = NULL,
          auto_advance_at = NULL,
          auto_advance_token = NULL,
          auto_advance_cancelled_at = NULL,
          queue_version = queue_version + 1,
          updated_at = v_now
      WHERE id = v_queue.id;

      PERFORM water_management_private.append_queue_item_event(
        v_queue.id, v_item.id, v_queue.organization_id, v_queue.pump_id,
        'started', NULL, NULL,
        jsonb_build_object(
          'operation_id', v_operation.id,
          'power_source_id', v_power_source_id,
          'started_at', v_now,
          'responsible_operator_id', v_item.assigned_operator_id,
          'started_by', 'pump_timer_worker'
        )
      );
      v_found := true;
    EXCEPTION WHEN unique_violation THEN
      -- Another start path won the one-active-operation constraint. The
      -- subtransaction rolls back this attempted start and leaves the token
      -- untouched so the next worker pass can re-evaluate safely.
      IF NOT EXISTS (
        SELECT 1 FROM public.pump_operations op
        WHERE op.pump_id = v_queue.pump_id
          AND op.status IN ('running', 'paused')
      ) THEN
        RAISE;
      END IF;
    END;

    IF v_found THEN
      v_started := v_started + 1;
    END IF;
  END LOOP;

  PERFORM set_config('water_management.pump_timer_system_actor', 'off', true);

  RETURN jsonb_build_object(
    'completed', v_completed,
    'started', v_started,
    'blocked', v_blocked,
    'worker', 'pump_timer_worker',
    'processed_at', clock_timestamp()
  );
END;
$process_pump_timer_system_jobs$;

ALTER FUNCTION water_management_private.process_pump_timer_system_jobs(integer)
  OWNER TO postgres;
REVOKE ALL ON FUNCTION water_management_private.process_pump_timer_system_jobs(integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION water_management_private.process_pump_timer_system_jobs(integer)
  TO postgres;

COMMENT ON FUNCTION water_management_private.process_pump_timer_system_jobs(integer) IS
  'Postgres-owned cron worker. Completes due running pump sessions and consumes due daily-queue auto-advance tokens with system-attributed audit events; API roles cannot execute it.';


-- Keep foreground completion on the same persisted timer boundary as the
-- background worker. A request that reaches PostgreSQL after the timer expiry
-- must not restart the three-second transition countdown from network arrival.
-- Manual early completion (or completion while paused) still gets a fresh
-- three-second transition window from the actual completion instant.
CREATE OR REPLACE FUNCTION water_management_private.complete_pump_operation_internal(
  p_operation_id uuid
)
RETURNS public.pump_operations
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $complete_pump_operation_aligned_handover$
DECLARE
  v_user_id uuid := auth.uid();
  v_organization_id uuid := water_management_private.current_user_organization_id();
  v_role public.app_role := water_management_private.current_user_role();
  v_now timestamptz;
  v_previous_status text;
  v_scheduled_end_at timestamptz;
  v_auto_advance_at timestamptz;
  v_operation public.pump_operations%ROWTYPE;
  v_queue public.daily_queues%ROWTYPE;
  v_queue_id uuid;
  v_completed_queue_item_id uuid;
  v_next_queue_item_id uuid;
  v_next_token uuid;
BEGIN
  IF v_user_id IS NULL OR v_organization_id IS NULL
     OR v_role NOT IN ('manager'::public.app_role, 'operator'::public.app_role) THEN
    RAISE EXCEPTION 'Not authorized to control pump operations' USING ERRCODE = '42501';
  END IF;

  -- Preserve the established queue -> operation lock order used by the
  -- timer worker and serialize foreground completion against queue actions.
  SELECT qi.daily_queue_id, qi.id
  INTO v_queue_id, v_completed_queue_item_id
  FROM public.queue_items qi
  WHERE qi.operation_id = p_operation_id
    AND qi.organization_id = v_organization_id;

  IF v_queue_id IS NOT NULL THEN
    SELECT q.* INTO v_queue
    FROM public.daily_queues q
    WHERE q.id = v_queue_id
      AND q.organization_id = v_organization_id
    FOR UPDATE;
  END IF;

  SELECT op.status::text INTO v_previous_status
  FROM public.pump_operations op
  WHERE op.id = p_operation_id
    AND op.organization_id = v_organization_id
    AND op.status IN ('running', 'paused')
    AND (v_role = 'manager' OR (
      op.operator_id = v_user_id AND EXISTS (
        SELECT 1 FROM public.pump_assignments pa
        WHERE pa.organization_id = v_organization_id
          AND pa.pump_id = op.pump_id
          AND pa.user_id = v_user_id
          AND pa.assignment_role = 'operator'::public.app_role
      )
    ))
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Operation is already completed or is not accessible' USING ERRCODE = 'P0002';
  END IF;

  -- Capture time only after the relevant rows are locked. This keeps ended_at,
  -- actual_seconds, and the transition deadline consistent under lock waits.
  v_now := clock_timestamp();

  UPDATE public.pump_operations op
  SET status = 'completed',
      ended_at = v_now,
      actual_seconds = GREATEST(
        0,
        floor(extract(epoch FROM (v_now - op.started_at)))::integer
        - op.paused_seconds
        - CASE WHEN op.paused_at IS NULL THEN 0
               ELSE GREATEST(0, floor(extract(epoch FROM (v_now - op.paused_at)))::integer)
          END
      ),
      paused_at = NULL,
      pause_reason = NULL,
      current_power_source_id = NULL,
      paused_seconds = op.paused_seconds
        + CASE WHEN op.paused_at IS NULL THEN 0
               ELSE GREATEST(0, floor(extract(epoch FROM (v_now - op.paused_at)))::integer)
          END
  WHERE op.id = p_operation_id
    AND op.organization_id = v_organization_id
    AND op.status IN ('running', 'paused')
  RETURNING op.* INTO v_operation;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Operation is already completed or is not accessible' USING ERRCODE = 'P0002';
  END IF;

  v_scheduled_end_at := v_operation.started_at
    + interval '1 minute' * v_operation.planned_minutes
    + interval '1 second' * v_operation.paused_seconds;

  IF v_previous_status = 'running' AND v_scheduled_end_at <= v_now THEN
    v_auto_advance_at := GREATEST(
      v_now,
      v_scheduled_end_at + interval '3 seconds'
    );
  ELSE
    v_auto_advance_at := v_now + interval '3 seconds';
  END IF;

  UPDATE public.pump_operation_power_segments
  SET ended_at = v_now
  WHERE operation_id = v_operation.id
    AND ended_at IS NULL;

  IF v_queue_id IS NOT NULL AND v_completed_queue_item_id IS NOT NULL THEN
    UPDATE public.queue_items
    SET status = 'completed',
        completed_at = v_now
    WHERE id = v_completed_queue_item_id
      AND daily_queue_id = v_queue_id
      AND status = 'running';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Completed operation is linked to a queue item that is not running'
        USING ERRCODE = '23514';
    END IF;

    PERFORM water_management_private.append_queue_item_event(
      v_queue_id, v_completed_queue_item_id, v_operation.organization_id, v_operation.pump_id,
      'completed', v_user_id, NULL,
      jsonb_build_object(
        'operation_id', v_operation.id,
        'actual_seconds', v_operation.actual_seconds,
        'completed_at', v_now
      )
    );

    SELECT qi.id INTO v_next_queue_item_id
    FROM public.queue_items qi
    WHERE qi.daily_queue_id = v_queue_id
      AND qi.status = 'queued'
    ORDER BY qi.sort_order, qi.id
    LIMIT 1
    FOR UPDATE;

    IF v_next_queue_item_id IS NOT NULL THEN
      v_next_token := gen_random_uuid();
      UPDATE public.daily_queues
      SET auto_advance_queue_item_id = v_next_queue_item_id,
          auto_advance_at = v_auto_advance_at,
          auto_advance_token = v_next_token,
          auto_advance_cancelled_at = NULL,
          queue_version = queue_version + 1,
          updated_at = v_now
      WHERE id = v_queue_id;

      PERFORM water_management_private.append_queue_item_event(
        v_queue_id, v_next_queue_item_id, v_operation.organization_id, v_operation.pump_id,
        'auto_advance_scheduled', v_user_id, NULL,
        jsonb_build_object(
          'auto_advance_at', v_auto_advance_at,
          'auto_advance_token', v_next_token,
          'completed_operation_id', v_operation.id
        )
      );
    ELSE
      UPDATE public.daily_queues
      SET status = 'closed',
          closed_at = v_now,
          auto_advance_queue_item_id = NULL,
          auto_advance_at = NULL,
          auto_advance_token = NULL,
          auto_advance_cancelled_at = NULL,
          queue_version = queue_version + 1,
          updated_at = v_now
      WHERE id = v_queue_id;

      PERFORM water_management_private.append_queue_item_event(
        v_queue_id, NULL, v_operation.organization_id, v_operation.pump_id,
        'queue_closed', v_user_id, NULL,
        jsonb_build_object('closed_at', v_now, 'completed_operation_id', v_operation.id)
      );
    END IF;
  END IF;

  RETURN v_operation;
END;
$complete_pump_operation_aligned_handover$;
ALTER FUNCTION water_management_private.complete_pump_operation_internal(uuid)
  OWNER TO postgres;
REVOKE ALL ON FUNCTION water_management_private.complete_pump_operation_internal(uuid)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION water_management_private.complete_pump_operation_internal(uuid)
  TO authenticated;

-- Operators may read the system-generated lifecycle events for their own
-- assigned queue items. Queue-wide events without an item remain manager /
-- supervisor scoped, preserving the existing redaction boundary.
DROP POLICY IF EXISTS queue_item_events_select_assigned ON public.queue_item_events;
CREATE POLICY queue_item_events_select_assigned
  ON public.queue_item_events
  FOR SELECT TO authenticated
  USING (
    organization_id = (SELECT water_management_private.current_user_organization_id())
    AND (
      (SELECT water_management_private.current_user_role()) = 'manager'::public.app_role
      OR (SELECT water_management_private.can_read_supervisor_pump_scope(
        organization_id, pump_id
      ))
      OR (
        (SELECT water_management_private.current_user_role()) = 'operator'::public.app_role
        AND (
          (actor_type = 'system' OR actor_id = (SELECT auth.uid()))
        )
        AND EXISTS (
          SELECT 1
          FROM public.queue_items qi
          WHERE qi.id = queue_item_events.queue_item_id
            AND qi.daily_queue_id = queue_item_events.daily_queue_id
            AND qi.organization_id = queue_item_events.organization_id
            AND qi.pump_id = queue_item_events.pump_id
            AND qi.assigned_operator_id = (SELECT auth.uid())
        )
      )
    )
  );

COMMENT ON COLUMN public.pump_operations.operator_id IS
  'Responsible operator for the operation. When a trusted timer worker starts it automatically, the worker is the event actor (actor_type=system) and this field remains the validated queue-item assignee.';
