-- Guarded one-off exceptions for published weekly schedules.
-- The recurring template is never mutated. All entitlement changes remain
-- inside the existing weekly entitlement ledger and transfer RPC.

-- A skipped allocation is explicitly forfeited, not left as phantom remaining
-- minutes that could be transferred or appear in a later report.
ALTER TABLE public.weekly_entitlement_cycles
  ADD COLUMN forfeited_minutes integer NOT NULL DEFAULT 0
    CHECK (forfeited_minutes >= 0);

ALTER TABLE public.weekly_entitlement_cycles
  DROP COLUMN remaining_minutes;

ALTER TABLE public.weekly_entitlement_cycles
  ADD COLUMN remaining_minutes integer
    GENERATED ALWAYS AS (
      quota_minutes - consumed_minutes - expired_minutes - forfeited_minutes
    ) STORED;

ALTER TABLE public.weekly_entitlement_cycles
  DROP CONSTRAINT weekly_entitlement_cycles_balance_check;

ALTER TABLE public.weekly_entitlement_cycles
  ADD CONSTRAINT weekly_entitlement_cycles_balance_check
  CHECK (
    consumed_minutes + expired_minutes + forfeited_minutes <= quota_minutes
  );

ALTER TABLE public.weekly_entitlement_cycles
  DROP CONSTRAINT weekly_entitlement_cycles_status_check;

ALTER TABLE public.weekly_entitlement_cycles
  ADD CONSTRAINT weekly_entitlement_cycles_status_check CHECK (
    (
      status = 'open'
      AND expired_at IS NULL
      AND expired_minutes = 0
    )
    OR (
      status = 'expired'
      AND expired_at IS NOT NULL
      AND expired_minutes = quota_minutes - consumed_minutes - forfeited_minutes
    )
  );

COMMENT ON COLUMN public.weekly_entitlement_cycles.forfeited_minutes IS
  'Weekly quota explicitly waived by a recorded schedule exception. These minutes can never be transferred or consumed.';
COMMENT ON COLUMN public.weekly_entitlement_cycles.remaining_minutes IS
  'Quota remaining after consumed, expired, and explicitly forfeited minutes.';

CREATE TABLE public.schedule_exceptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  pump_id uuid NOT NULL,
  weekly_schedule_id uuid NOT NULL,
  exception_kind text NOT NULL
    CHECK (exception_kind IN ('skip', 'move', 'add', 'adjust')),
  source_date date,
  target_date date,
  schedule_entry_id uuid,
  subscriber_id uuid,
  subscriber_name_snapshot text NOT NULL
    CHECK (char_length(btrim(subscriber_name_snapshot)) BETWEEN 2 AND 120),
  branch_id uuid,
  source_type text,
  planned_minutes integer NOT NULL CHECK (planned_minutes BETWEEN 1 AND 1440),
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 2 AND 240),
  actor_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT schedule_exceptions_shape_check CHECK (
    (
      exception_kind = 'skip'
      AND source_date IS NOT NULL
      AND target_date IS NULL
      AND schedule_entry_id IS NOT NULL
      AND subscriber_id IS NOT NULL
      AND source_type = 'weekly'
    )
    OR (
      exception_kind = 'move'
      AND source_date IS NOT NULL
      AND target_date IS NOT NULL
      AND target_date <> source_date
      AND schedule_entry_id IS NOT NULL
      AND subscriber_id IS NOT NULL
      AND source_type = 'weekly_reassigned'
    )
    OR (
      exception_kind = 'adjust'
      AND source_date IS NOT NULL
      AND target_date IS NULL
      AND schedule_entry_id IS NOT NULL
      AND subscriber_id IS NOT NULL
      AND source_type = 'weekly'
    )
    OR (
      exception_kind = 'add'
      AND source_date IS NULL
      AND target_date IS NOT NULL
      AND schedule_entry_id IS NULL
      AND (
        (source_type = 'additional_registered' AND subscriber_id IS NOT NULL)
        OR (source_type = 'additional_guest' AND subscriber_id IS NULL AND branch_id IS NULL)
      )
    )
  )
);

-- History is a deliberately denormalized audit snapshot. It does not cascade
-- away when a schedule, pump, or subscriber is later archived/deleted.
CREATE UNIQUE INDEX schedule_exceptions_entry_day_uidx
  ON public.schedule_exceptions (
    organization_id, pump_id, weekly_schedule_id, source_date, schedule_entry_id
  )
  WHERE exception_kind IN ('skip', 'move', 'adjust');

CREATE UNIQUE INDEX schedule_exceptions_move_target_subscriber_uidx
  ON public.schedule_exceptions (
    organization_id, pump_id, weekly_schedule_id, target_date, subscriber_id
  )
  WHERE exception_kind = 'move';

CREATE INDEX schedule_exceptions_target_date_idx
  ON public.schedule_exceptions (
    organization_id, pump_id, weekly_schedule_id, target_date, created_at
  )
  WHERE target_date IS NOT NULL;

CREATE INDEX schedule_exceptions_source_date_idx
  ON public.schedule_exceptions (
    organization_id, pump_id, weekly_schedule_id, source_date
  )
  WHERE source_date IS NOT NULL;

ALTER TABLE public.schedule_exceptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.schedule_exceptions FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.schedule_exceptions TO authenticated;

CREATE POLICY schedule_exceptions_manager_select
  ON public.schedule_exceptions
  FOR SELECT TO authenticated
  USING (
    organization_id = (SELECT water_management_private.current_user_organization_id())
    AND (SELECT water_management_private.current_user_role()) = 'manager'::public.app_role
  );

CREATE FUNCTION water_management_private.reject_schedule_exception_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $reject_schedule_exception_mutation$
BEGIN
  RAISE EXCEPTION 'Schedule exception history is append-only'
    USING ERRCODE = '42501';
END;
$reject_schedule_exception_mutation$;

REVOKE ALL ON FUNCTION water_management_private.reject_schedule_exception_mutation()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER schedule_exceptions_append_only
  BEFORE UPDATE OR DELETE ON public.schedule_exceptions
  FOR EACH ROW
  EXECUTE FUNCTION water_management_private.reject_schedule_exception_mutation();

-- Explicit skips reduce the weekly balance and must also be considered during
-- automatic cycle expiry. They are not silently counted as carried minutes.
CREATE OR REPLACE FUNCTION water_management_private.expire_due_weekly_entitlement_cycles(
  p_organization_id uuid,
  p_pump_id uuid,
  p_today date,
  p_actor_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $expire_due_weekly_entitlement_cycles$
DECLARE
  v_cycle public.weekly_entitlement_cycles%ROWTYPE;
  v_expired_minutes integer;
BEGIN
  FOR v_cycle IN
    SELECT c.*
    FROM public.weekly_entitlement_cycles c
    WHERE c.organization_id = p_organization_id
      AND c.pump_id = p_pump_id
      AND c.status = 'open'
      AND c.cycle_end < p_today
      AND NOT EXISTS (
        SELECT 1
        FROM public.weekly_entitlement_allocations a
        JOIN public.queue_items qi
          ON qi.weekly_entitlement_allocation_id = a.id
        WHERE a.weekly_entitlement_cycle_id = c.id
          AND qi.status = 'running'
      )
    ORDER BY c.cycle_start, c.subscriber_id
    FOR UPDATE
  LOOP
    v_expired_minutes :=
      v_cycle.quota_minutes - v_cycle.consumed_minutes - v_cycle.forfeited_minutes;

    UPDATE public.weekly_entitlement_cycles
    SET status = 'expired',
        expired_minutes = v_expired_minutes,
        expired_at = clock_timestamp()
    WHERE id = v_cycle.id;

    PERFORM water_management_private.append_weekly_entitlement_event(
      v_cycle.id, NULL, NULL, 'cycle_expired',
      CASE WHEN v_expired_minutes > 0 THEN v_expired_minutes ELSE NULL END,
      v_cycle.cycle_start, v_cycle.cycle_end, p_actor_id, NULL,
      jsonb_build_object(
        'quota_minutes', v_cycle.quota_minutes,
        'consumed_minutes', v_cycle.consumed_minutes,
        'forfeited_minutes', v_cycle.forfeited_minutes,
        'expired_minutes', v_expired_minutes
      )
    );
  END LOOP;
END;
$expire_due_weekly_entitlement_cycles$;

REVOKE ALL ON FUNCTION water_management_private.expire_due_weekly_entitlement_cycles(
  uuid, uuid, date, uuid
) FROM PUBLIC, anon, authenticated, service_role;

ALTER TABLE public.weekly_entitlement_events
  DROP CONSTRAINT weekly_entitlement_events_event_type_check;

ALTER TABLE public.weekly_entitlement_events
  ADD CONSTRAINT weekly_entitlement_events_event_type_check CHECK (
    event_type IN (
      'cycle_opened',
      'minutes_consumed',
      'minutes_transferred',
      'manual_reconciliation',
      'cycle_expired',
      'scheduled_item_skipped'
    )
  );

CREATE OR REPLACE FUNCTION water_management_private.create_schedule_exception_internal(
  p_pump_id uuid,
  p_kind text,
  p_source_date date DEFAULT NULL,
  p_target_date date DEFAULT NULL,
  p_schedule_entry_id uuid DEFAULT NULL,
  p_subscriber_id uuid DEFAULT NULL,
  p_subscriber_name text DEFAULT NULL,
  p_planned_minutes integer DEFAULT NULL,
  p_reason text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $create_schedule_exception_internal$
DECLARE
  v_user_id uuid := auth.uid();
  v_organization_id uuid := water_management_private.current_user_organization_id();
  v_role public.app_role := water_management_private.current_user_role();
  v_today date := (clock_timestamp() AT TIME ZONE 'Asia/Hebron')::date;
  v_schedule public.weekly_schedules%ROWTYPE;
  v_entry public.schedule_entries%ROWTYPE;
  v_subscriber public.subscribers%ROWTYPE;
  v_cycle public.weekly_entitlement_cycles%ROWTYPE;
  v_allocation public.weekly_entitlement_allocations%ROWTYPE;
  v_donor record;
  v_exception_id uuid := gen_random_uuid();
  v_reference_date date;
  v_cycle_start date;
  v_target_cycle_start date;
  v_affected_dates date[];
  v_source_type text;
  v_name text;
  v_branch_id uuid;
  v_requested_minutes integer;
  v_transfer_minutes integer;
  v_transfer_remaining integer;
BEGIN
  IF v_user_id IS NULL OR v_organization_id IS NULL
     OR v_role <> 'manager'::public.app_role THEN
    RAISE EXCEPTION 'Only the organization manager can create schedule exceptions'
      USING ERRCODE = '42501';
  END IF;

  IF p_pump_id IS NULL
     OR p_kind IS NULL
     OR p_kind NOT IN ('skip', 'move', 'add', 'adjust')
     OR char_length(btrim(COALESCE(p_reason, ''))) NOT BETWEEN 2 AND 240 THEN
    RAISE EXCEPTION 'A valid pump, exception type, and reason are required'
      USING ERRCODE = '22023';
  END IF;

  IF p_planned_minutes IS NOT NULL
     AND p_planned_minutes NOT BETWEEN 1 AND 1440 THEN
    RAISE EXCEPTION 'Exception duration must be between 1 and 1440 minutes'
      USING ERRCODE = '22023';
  END IF;

  IF p_kind = 'add' THEN
    IF p_source_date IS NOT NULL OR p_target_date IS NULL
       OR p_schedule_entry_id IS NOT NULL OR p_planned_minutes IS NULL THEN
      RAISE EXCEPTION 'An additional session requires only a target date and a positive duration'
        USING ERRCODE = '22023';
    END IF;
    v_reference_date := p_target_date;
  ELSE
    IF p_source_date IS NULL OR p_schedule_entry_id IS NULL THEN
      RAISE EXCEPTION 'A source date and weekly schedule entry are required'
        USING ERRCODE = '22023';
    END IF;
    IF p_kind IN ('skip', 'adjust') AND p_target_date IS NOT NULL THEN
      RAISE EXCEPTION 'Skip and adjustment exceptions cannot have a target date'
        USING ERRCODE = '22023';
    END IF;
    IF p_kind = 'move' AND (
      p_target_date IS NULL OR p_target_date = p_source_date OR p_planned_minutes IS NULL
    ) THEN
      RAISE EXCEPTION 'A move requires a different target date and an explicit duration'
        USING ERRCODE = '22023';
    END IF;
    IF p_kind = 'skip' AND p_planned_minutes IS NOT NULL THEN
      RAISE EXCEPTION 'A skip duration is derived from the original weekly allocation'
        USING ERRCODE = '22023';
    END IF;
    IF p_kind = 'adjust' AND p_planned_minutes IS NULL THEN
      RAISE EXCEPTION 'A duration adjustment requires a positive requested duration'
        USING ERRCODE = '22023';
    END IF;
    v_reference_date := p_source_date;
  END IF;

  IF v_reference_date < v_today
     OR (p_target_date IS NOT NULL AND p_target_date < v_today) THEN
    RAISE EXCEPTION 'Schedule exceptions can only affect today or future dates'
      USING ERRCODE = '22023';
  END IF;

  -- Serialize exception creation with queue generation, transfers, and
  -- subscriber reassignment. All are scoped to the same pump lock.
  PERFORM 1
  FROM public.pumps p
  WHERE p.id = p_pump_id
    AND p.organization_id = v_organization_id
    AND p.status = 'active'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pump is not active or not accessible'
      USING ERRCODE = '42501';
  END IF;

  SELECT ws.* INTO v_schedule
  FROM public.weekly_schedules ws
  WHERE ws.organization_id = v_organization_id
    AND ws.pump_id = p_pump_id
    AND ws.status = 'active'
    AND v_reference_date >= ws.effective_from
    AND (ws.effective_to IS NULL OR v_reference_date <= ws.effective_to)
  ORDER BY ws.effective_from DESC, ws.created_at DESC
  LIMIT 1
  FOR KEY SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No active weekly schedule applies to the exception date'
      USING ERRCODE = 'P0002';
  END IF;

  IF p_target_date IS NOT NULL THEN
    v_target_cycle_start := p_target_date - (
      (extract(isodow FROM p_target_date)::integer - v_schedule.week_starts_on + 7) % 7
    );
    IF p_kind = 'move' AND (
      v_target_cycle_start IS DISTINCT FROM
        p_source_date - (
          (extract(isodow FROM p_source_date)::integer - v_schedule.week_starts_on + 7) % 7
        )
      OR p_target_date < v_schedule.effective_from
      OR (v_schedule.effective_to IS NOT NULL AND p_target_date > v_schedule.effective_to)
    ) THEN
      RAISE EXCEPTION 'A moved weekly allocation must remain inside the same effective weekly cycle'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  v_affected_dates := CASE
    WHEN p_kind = 'move' THEN ARRAY[p_source_date, p_target_date]
    WHEN p_kind = 'add' THEN ARRAY[p_target_date]
    ELSE ARRAY[p_source_date]
  END;

  IF EXISTS (
    SELECT 1
    FROM public.daily_queues q
    WHERE q.organization_id = v_organization_id
      AND q.pump_id = p_pump_id
      AND q.queue_date = ANY(v_affected_dates)
  ) THEN
    RAISE EXCEPTION 'A daily queue already exists for an affected date; exceptions must be saved before queue generation'
      USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.daily_work_reports r
    WHERE r.organization_id = v_organization_id
      AND r.pump_id = p_pump_id
      AND r.work_date = ANY(v_affected_dates)
  ) THEN
    RAISE EXCEPTION 'An existing daily work report makes the affected date immutable'
      USING ERRCODE = '55000';
  END IF;

  IF p_kind = 'add' THEN
    IF p_subscriber_id IS NULL THEN
      v_source_type := 'additional_guest';
      v_name := btrim(COALESCE(p_subscriber_name, ''));
      v_branch_id := NULL;
      IF char_length(v_name) NOT BETWEEN 2 AND 120 THEN
        RAISE EXCEPTION 'A guest session requires a name from 2 to 120 characters'
          USING ERRCODE = '22023';
      END IF;
    ELSE
      SELECT s.* INTO v_subscriber
      FROM public.subscribers s
      WHERE s.id = p_subscriber_id
        AND s.organization_id = v_organization_id
        AND s.pump_id = p_pump_id
        AND s.is_active
      FOR KEY SHARE;

      IF NOT FOUND OR v_subscriber.operator_id IS NULL THEN
        RAISE EXCEPTION 'An additional registered session requires an active subscriber with an assigned operator'
          USING ERRCODE = '23503';
      END IF;
      v_source_type := 'additional_registered';
      v_name := v_subscriber.full_name;
      v_branch_id := v_subscriber.branch_id;
    END IF;

    INSERT INTO public.schedule_exceptions (
      id, organization_id, pump_id, weekly_schedule_id, exception_kind,
      source_date, target_date, schedule_entry_id, subscriber_id,
      subscriber_name_snapshot, branch_id, source_type, planned_minutes,
      reason, actor_id
    ) VALUES (
      v_exception_id, v_organization_id, p_pump_id, v_schedule.id, 'add',
      NULL, p_target_date, NULL, p_subscriber_id,
      v_name, v_branch_id, v_source_type, p_planned_minutes,
      btrim(p_reason), v_user_id
    );

    RETURN v_exception_id;
  END IF;

  SELECT e.* INTO v_entry
  FROM public.schedule_entries e
  WHERE e.id = p_schedule_entry_id
    AND e.weekly_schedule_id = v_schedule.id
    AND e.organization_id = v_organization_id
    AND e.pump_id = p_pump_id
    AND e.weekday = extract(isodow FROM p_source_date)::integer
  FOR KEY SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'The selected schedule entry does not belong to the source date'
      USING ERRCODE = '23503';
  END IF;

  SELECT s.* INTO v_subscriber
  FROM public.subscribers s
  WHERE s.id = v_entry.subscriber_id
    AND s.organization_id = v_organization_id
    AND s.pump_id = p_pump_id
    AND s.is_active
  FOR KEY SHARE;

  IF NOT FOUND OR (p_subscriber_id IS NOT NULL AND p_subscriber_id <> v_subscriber.id) THEN
    RAISE EXCEPTION 'The scheduled subscriber is not active or does not match the selected entry'
      USING ERRCODE = '23503';
  END IF;

  v_name := v_subscriber.full_name;
  v_branch_id := v_subscriber.branch_id;
  v_source_type := 'weekly';

  IF p_kind = 'move' AND EXISTS (
    SELECT 1
    FROM public.schedule_entries e
    WHERE e.weekly_schedule_id = v_schedule.id
      AND e.organization_id = v_organization_id
      AND e.pump_id = p_pump_id
      AND e.subscriber_id = v_subscriber.id
      AND e.weekday = extract(isodow FROM p_target_date)::integer
  ) THEN
    RAISE EXCEPTION 'The subscriber already has a recurring entry on the target date'
      USING ERRCODE = '23505';
  END IF;

  v_cycle_start := p_source_date - (
    (extract(isodow FROM p_source_date)::integer - v_schedule.week_starts_on + 7) % 7
  );

  PERFORM water_management_private.ensure_weekly_entitlement_cycle(
    v_schedule.id, v_organization_id, p_pump_id, v_cycle_start, v_user_id
  );

  SELECT c.* INTO v_cycle
  FROM public.weekly_entitlement_cycles c
  WHERE c.weekly_schedule_id = v_schedule.id
    AND c.organization_id = v_organization_id
    AND c.pump_id = p_pump_id
    AND c.subscriber_id = v_subscriber.id
    AND c.cycle_start = v_cycle_start;

  IF NOT FOUND OR v_cycle.status <> 'open' THEN
    RAISE EXCEPTION 'The weekly entitlement cycle is not open'
      USING ERRCODE = '55000';
  END IF;

  SELECT a.* INTO v_allocation
  FROM public.weekly_entitlement_allocations a
  WHERE a.weekly_entitlement_cycle_id = v_cycle.id
    AND a.allocation_date = p_source_date
    AND a.source_schedule_entry_id = v_entry.id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No weekly entitlement allocation exists for the selected schedule entry'
      USING ERRCODE = '23503';
  END IF;

  IF p_kind = 'skip' THEN
    -- Lock cycle before allocation, matching the ledger's completion order.
    SELECT c.* INTO v_cycle
    FROM public.weekly_entitlement_cycles c
    WHERE c.id = v_cycle.id
    FOR UPDATE;

    SELECT a.* INTO v_allocation
    FROM public.weekly_entitlement_allocations a
    WHERE a.id = v_allocation.id
    FOR UPDATE;

    IF v_allocation.allocated_minutes <= 0
       OR v_allocation.consumed_minutes <> 0
       OR v_allocation.allocated_minutes > v_cycle.remaining_minutes THEN
      RAISE EXCEPTION 'The selected allocation is empty, already consumed, or no longer available to skip'
        USING ERRCODE = '55000';
    END IF;

    UPDATE public.weekly_entitlement_cycles
    SET forfeited_minutes = forfeited_minutes + v_allocation.allocated_minutes
    WHERE id = v_cycle.id;

    UPDATE public.weekly_entitlement_allocations
    SET allocated_minutes = 0,
        updated_at = clock_timestamp()
    WHERE id = v_allocation.id;

    PERFORM water_management_private.append_weekly_entitlement_event(
      v_cycle.id, v_allocation.id, NULL, 'scheduled_item_skipped',
      v_allocation.allocated_minutes, p_source_date, NULL, v_user_id,
      p_reason,
      jsonb_build_object(
        'schedule_entry_id', v_entry.id,
        'forfeited_minutes', v_allocation.allocated_minutes,
        'weekly_forfeited_after', v_cycle.forfeited_minutes + v_allocation.allocated_minutes
      )
    );

    INSERT INTO public.schedule_exceptions (
      id, organization_id, pump_id, weekly_schedule_id, exception_kind,
      source_date, target_date, schedule_entry_id, subscriber_id,
      subscriber_name_snapshot, branch_id, source_type, planned_minutes,
      reason, actor_id
    ) VALUES (
      v_exception_id, v_organization_id, p_pump_id, v_schedule.id, 'skip',
      p_source_date, NULL, v_entry.id, v_subscriber.id,
      v_name, v_branch_id, 'weekly', v_allocation.allocated_minutes,
      btrim(p_reason), v_user_id
    );

    RETURN v_exception_id;
  ELSIF p_kind = 'move' THEN
    IF v_allocation.allocated_minutes <= 0
       OR v_allocation.consumed_minutes <> 0
       OR p_planned_minutes <> v_allocation.allocated_minutes THEN
      RAISE EXCEPTION 'A moved appointment must transfer its complete, unused daily allocation'
        USING ERRCODE = '22023';
    END IF;

    PERFORM water_management_private.transfer_weekly_entitlement_minutes_internal(
      v_allocation.id, p_target_date, v_allocation.allocated_minutes, p_reason
    );

    v_source_type := 'weekly_reassigned';
  ELSIF p_kind = 'adjust' THEN
    v_transfer_remaining := GREATEST(0, p_planned_minutes - v_allocation.allocated_minutes);

    IF v_transfer_remaining > 0 THEN
      FOR v_donor IN
        SELECT a.id, a.available_minutes
        FROM public.weekly_entitlement_allocations a
        WHERE a.weekly_entitlement_cycle_id = v_cycle.id
          AND a.allocation_date > p_source_date
          AND a.available_minutes > 0
          AND NOT EXISTS (
            SELECT 1
            FROM public.queue_items qi
            WHERE qi.weekly_entitlement_allocation_id = a.id
              AND qi.status = 'running'
          )
          AND NOT EXISTS (
            SELECT 1
            FROM public.daily_queues q
            WHERE q.organization_id = a.organization_id
              AND q.pump_id = a.pump_id
              AND q.queue_date = a.allocation_date
              AND q.status = 'closed'
          )
          AND NOT EXISTS (
            SELECT 1
            FROM public.daily_work_reports r
            WHERE r.organization_id = a.organization_id
              AND r.pump_id = a.pump_id
              AND r.work_date = a.allocation_date
          )
        ORDER BY a.allocation_date, a.id
      LOOP
        v_transfer_minutes := LEAST(v_transfer_remaining, v_donor.available_minutes);
        PERFORM water_management_private.transfer_weekly_entitlement_minutes_internal(
          v_donor.id, p_source_date, v_transfer_minutes, p_reason
        );
        v_transfer_remaining := v_transfer_remaining - v_transfer_minutes;
        EXIT WHEN v_transfer_remaining = 0;
      END LOOP;

      IF v_transfer_remaining > 0 THEN
        RAISE EXCEPTION 'The requested duration exceeds the subscriber’s unconsumed allocations on later days in this weekly cycle'
          USING ERRCODE = '22023';
      END IF;
    END IF;

    SELECT a.* INTO v_allocation
    FROM public.weekly_entitlement_allocations a
    WHERE a.weekly_entitlement_cycle_id = v_cycle.id
      AND a.allocation_date = p_source_date
      AND a.source_schedule_entry_id = v_entry.id;

    IF NOT FOUND OR v_allocation.allocated_minutes < p_planned_minutes THEN
      RAISE EXCEPTION 'The weekly allocation could not support the adjusted duration'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  INSERT INTO public.schedule_exceptions (
    id, organization_id, pump_id, weekly_schedule_id, exception_kind,
    source_date, target_date, schedule_entry_id, subscriber_id,
    subscriber_name_snapshot, branch_id, source_type, planned_minutes,
    reason, actor_id
  ) VALUES (
    v_exception_id, v_organization_id, p_pump_id, v_schedule.id, p_kind,
    p_source_date, p_target_date, v_entry.id, v_subscriber.id,
    v_name, v_branch_id, v_source_type,
    CASE WHEN p_kind = 'skip' THEN v_allocation.allocated_minutes ELSE p_planned_minutes END,
    btrim(p_reason), v_user_id
  );

  RETURN v_exception_id;
END;
$create_schedule_exception_internal$;

REVOKE ALL ON FUNCTION water_management_private.create_schedule_exception_internal(
  uuid, text, date, date, uuid, uuid, text, integer, text
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION water_management_private.create_schedule_exception_internal(
  uuid, text, date, date, uuid, uuid, text, integer, text
) TO authenticated;

CREATE OR REPLACE FUNCTION public.create_schedule_exception(
  p_pump_id uuid,
  p_kind text,
  p_source_date date DEFAULT NULL,
  p_target_date date DEFAULT NULL,
  p_schedule_entry_id uuid DEFAULT NULL,
  p_subscriber_id uuid DEFAULT NULL,
  p_subscriber_name text DEFAULT NULL,
  p_planned_minutes integer DEFAULT NULL,
  p_reason text DEFAULT NULL
)
RETURNS uuid
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $create_schedule_exception_rpc$
  SELECT water_management_private.create_schedule_exception_internal(
    p_pump_id, p_kind, p_source_date, p_target_date, p_schedule_entry_id,
    p_subscriber_id, p_subscriber_name, p_planned_minutes, p_reason
  )
$create_schedule_exception_rpc$;

REVOKE ALL ON FUNCTION public.create_schedule_exception(
  uuid, text, date, date, uuid, uuid, text, integer, text
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_schedule_exception(
  uuid, text, date, date, uuid, uuid, text, integer, text
) TO authenticated;

-- Apply a one-time duration only after the authoritative allocation trigger
-- has attached the correct weekly ledger row to the new queue item.
CREATE FUNCTION water_management_private.apply_schedule_exception_to_queue_item()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $apply_schedule_exception_to_queue_item$
DECLARE
  v_queue public.daily_queues%ROWTYPE;
  v_exception public.schedule_exceptions%ROWTYPE;
BEGIN
  IF NEW.source_type <> 'weekly' OR NEW.schedule_entry_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT q.* INTO v_queue
  FROM public.daily_queues q
  WHERE q.id = NEW.daily_queue_id
    AND q.organization_id = NEW.organization_id
    AND q.pump_id = NEW.pump_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Daily queue not found while applying schedule exception'
      USING ERRCODE = '23503';
  END IF;

  SELECT e.* INTO v_exception
  FROM public.schedule_exceptions e
  WHERE e.organization_id = NEW.organization_id
    AND e.pump_id = NEW.pump_id
    AND e.weekly_schedule_id = v_queue.weekly_schedule_id
    AND e.exception_kind = 'adjust'
    AND e.source_date = v_queue.queue_date
    AND e.schedule_entry_id = NEW.schedule_entry_id;

  IF FOUND THEN
    IF v_exception.planned_minutes > NEW.planned_minutes THEN
      RAISE EXCEPTION 'Adjusted duration exceeds the authoritative weekly allocation'
        USING ERRCODE = '23514';
    END IF;
    NEW.planned_minutes := v_exception.planned_minutes;
  END IF;

  RETURN NEW;
END;
$apply_schedule_exception_to_queue_item$;

REVOKE ALL ON FUNCTION water_management_private.apply_schedule_exception_to_queue_item()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER z_apply_schedule_exception_to_queue_item
  BEFORE INSERT ON public.queue_items
  FOR EACH ROW
  EXECUTE FUNCTION water_management_private.apply_schedule_exception_to_queue_item();

-- Additional one-off sessions are materialized after weekly entitlement
-- snapshots. The normal queue-item triggers still assign operators and
-- validate tenant/pump/subscriber/branch scope.
CREATE FUNCTION water_management_private.materialize_additional_schedule_exceptions()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $materialize_additional_schedule_exceptions$
BEGIN
  -- Weekly allocations transferred to a date without a recurring schedule
  -- entry must still become executable queue items when that date is opened.
  -- Existing target items are left intact; the allocation row remains the
  -- authoritative source of planned minutes and consumption.
  INSERT INTO public.queue_items (
    daily_queue_id, organization_id, pump_id, source_type,
    schedule_entry_id, subscriber_id, subscriber_name_snapshot,
    branch_id, branch_name_snapshot, planned_minutes, sort_order
  )
  SELECT
    NEW.id,
    NEW.organization_id,
    NEW.pump_id,
    'weekly_reassigned',
    NULL,
    a.subscriber_id,
    s.full_name,
    s.branch_id,
    b.name,
    a.allocated_minutes,
    2000000 + row_number() OVER (ORDER BY a.created_at, a.id)::integer - 1
  FROM public.weekly_entitlement_allocations a
  JOIN public.weekly_entitlement_cycles c
    ON c.id = a.weekly_entitlement_cycle_id
   AND c.organization_id = a.organization_id
   AND c.pump_id = a.pump_id
  JOIN public.subscribers s
    ON s.id = a.subscriber_id
   AND s.organization_id = a.organization_id
   AND s.pump_id = a.pump_id
   AND s.is_active
  LEFT JOIN public.branches b
    ON b.id = s.branch_id
   AND b.organization_id = s.organization_id
   AND b.pump_id = s.pump_id
  WHERE c.weekly_schedule_id = NEW.weekly_schedule_id
    AND c.cycle_start = NEW.weekly_cycle_start
    AND a.organization_id = NEW.organization_id
    AND a.pump_id = NEW.pump_id
    AND a.allocation_date = NEW.queue_date
    AND a.source_schedule_entry_id IS NULL
    AND a.available_minutes > 0
    AND NOT EXISTS (
      SELECT 1
      FROM public.queue_items existing
      WHERE existing.weekly_entitlement_allocation_id = a.id
    )
  ORDER BY a.created_at, a.id;

  INSERT INTO public.queue_items (
    daily_queue_id, organization_id, pump_id, source_type,
    schedule_entry_id, subscriber_id, subscriber_name_snapshot,
    branch_id, branch_name_snapshot, planned_minutes, sort_order
  )
  SELECT
    NEW.id,
    NEW.organization_id,
    NEW.pump_id,
    e.source_type,
    NULL,
    e.subscriber_id,
    e.subscriber_name_snapshot,
    e.branch_id,
    b.name,
    e.planned_minutes,
    4000000 + row_number() OVER (ORDER BY e.created_at, e.id)::integer - 1
  FROM public.schedule_exceptions e
  LEFT JOIN public.branches b
    ON b.id = e.branch_id
   AND b.organization_id = e.organization_id
   AND b.pump_id = e.pump_id
  WHERE e.organization_id = NEW.organization_id
    AND e.pump_id = NEW.pump_id
    AND e.weekly_schedule_id = NEW.weekly_schedule_id
    AND e.exception_kind = 'add'
    AND e.target_date = NEW.queue_date
  ORDER BY e.created_at, e.id;

  RETURN NEW;
END;
$materialize_additional_schedule_exceptions$;

REVOKE ALL ON FUNCTION water_management_private.materialize_additional_schedule_exceptions()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER z_materialize_additional_schedule_exceptions
  AFTER INSERT ON public.daily_queues
  FOR EACH ROW
  EXECUTE FUNCTION water_management_private.materialize_additional_schedule_exceptions();


-- The weekly entitlement allocation remains the quota balance, while a
-- one-date duration reduction changes what was planned for that daily report.
-- Run after prepare_weekly_entitlement_report_item so this snapshot reflects
-- the actual queue duration without rewriting the reusable schedule or quota.
CREATE FUNCTION water_management_private.apply_schedule_exception_to_report_item()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $apply_schedule_exception_to_report_item$
DECLARE
  v_work_date date;
  v_schedule_id uuid;
  v_adjusted_minutes integer;
BEGIN
  IF NEW.entry_type <> 'weekly' OR NEW.schedule_entry_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT r.work_date INTO v_work_date
  FROM public.daily_work_reports r
  WHERE r.id = NEW.daily_work_report_id
    AND r.organization_id = NEW.organization_id
    AND r.pump_id = NEW.pump_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Daily report not found while applying its schedule exception'
      USING ERRCODE = '23503';
  END IF;

  SELECT e.weekly_schedule_id INTO v_schedule_id
  FROM public.schedule_entries e
  WHERE e.id = NEW.schedule_entry_id
    AND e.organization_id = NEW.organization_id
    AND e.pump_id = NEW.pump_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Schedule entry not found while applying its report duration'
      USING ERRCODE = '23503';
  END IF;

  SELECT se.planned_minutes INTO v_adjusted_minutes
  FROM public.schedule_exceptions se
  WHERE se.organization_id = NEW.organization_id
    AND se.pump_id = NEW.pump_id
    AND se.weekly_schedule_id = v_schedule_id
    AND se.exception_kind = 'adjust'
    AND se.source_date = v_work_date
    AND se.schedule_entry_id = NEW.schedule_entry_id;

  IF FOUND THEN
    NEW.scheduled_minutes := v_adjusted_minutes;
    IF COALESCE(NEW.manual_minutes, 0) >
       GREATEST(0, NEW.scheduled_minutes - COALESCE(NEW.app_recorded_minutes, 0)) THEN
      RAISE EXCEPTION 'Manual weekly report minutes exceed the adjusted daily duration'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  RETURN NEW;
END;
$apply_schedule_exception_to_report_item$;

REVOKE ALL ON FUNCTION water_management_private.apply_schedule_exception_to_report_item()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER z_apply_schedule_exception_to_report_item
  BEFORE INSERT OR UPDATE ON public.daily_work_report_items
  FOR EACH ROW
  EXECUTE FUNCTION water_management_private.apply_schedule_exception_to_report_item();

COMMENT ON TABLE public.schedule_exceptions IS
  'Append-only, manager-authored one-date exceptions for a recurring weekly schedule. Queue generation materializes them without mutating the recurring template.';
COMMENT ON FUNCTION public.create_schedule_exception(
  uuid, text, date, date, uuid, uuid, text, integer, text
) IS
  'Creates a guarded one-off skip, move, additional session, or duration adjustment. Weekly quota changes are applied transactionally through the entitlement ledger.';
