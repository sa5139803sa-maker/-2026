-- End-to-end database coverage for one-off schedule exceptions.
-- Included by tenant_isolation.sql after daily_queue.sql has activated the
-- existing fixture schedule and created today's queue. All test dates below
-- are in future weekly cycles so they do not alter the queue/reassignment
-- fixtures used by the remainder of the isolation suite.

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000001', true);

DO $schedule_exception_database_contract$
DECLARE
  v_today date := (clock_timestamp() AT TIME ZONE 'Asia/Hebron')::date;
  v_iso_weekday integer := extract(isodow FROM (clock_timestamp() AT TIME ZONE 'Asia/Hebron')::date)::integer;
  v_current_week_start date;
  v_test_cycle_start date;
  v_adjust_cycle_start date;
  v_first_entry_date date;
  v_second_entry_date date;
  v_move_target_date date;
  v_adjust_date date;
  v_target_offset integer;
  v_skip_allocation_id uuid;
  v_move_source_allocation_id uuid;
  v_move_target_allocation_id uuid;
  v_adjust_allocation_id uuid;
  v_move_queue_id uuid;
  v_skip_queue_id uuid;
  v_adjust_queue_id uuid;
  v_skip_minutes integer;
  v_forfeited_minutes integer;
  v_remaining_minutes integer;
  v_rejected boolean;
  v_visible_count integer;
  v_queue_item_count integer;
  v_guest_count integer;
  v_registered_count integer;
  v_planned_minutes integer;
  v_source_id uuid;
  v_report public.daily_work_reports%ROWTYPE;
  v_started_at timestamptz;
  v_ended_at timestamptz;
BEGIN
  v_current_week_start := v_today - ((v_iso_weekday - 1 + 7) % 7);
  -- Skip and move are exercised in a complete future week, while adjustment
  -- uses the following cycle so each independent scenario starts untouched.
  v_test_cycle_start := v_current_week_start + 14;
  v_adjust_cycle_start := v_test_cycle_start + 7;

  v_first_entry_date := v_test_cycle_start + (v_iso_weekday - 1);
  v_second_entry_date := v_test_cycle_start + ((v_iso_weekday % 7));
  v_adjust_date := v_adjust_cycle_start + (v_iso_weekday - 1);

  -- Find a day with no recurring entry for this subscriber. The move is
  -- intentionally routed to this date to test queue materialization of a
  -- transferred allocation whose schedule_entry_id is NULL.
  SELECT candidate.offset_days
  INTO v_target_offset
  FROM generate_series(0, 6) AS candidate(offset_days)
  WHERE NOT EXISTS (
    SELECT 1
    FROM public.schedule_entries e
    WHERE e.weekly_schedule_id = '50000000-0000-4000-8000-000000000001'
      AND e.subscriber_id = '30000000-0000-4000-8000-000000000001'
      AND e.weekday = extract(isodow FROM (v_test_cycle_start + candidate.offset_days))::integer
  )
  ORDER BY candidate.offset_days
  LIMIT 1;

  IF v_target_offset IS NULL THEN
    RAISE EXCEPTION 'The integration fixture needs one weekday without a recurring entry';
  END IF;
  v_move_target_date := v_test_cycle_start + v_target_offset;

  -- 1. Skip: the full unused daily allocation becomes an explicit forfeiture.
  PERFORM public.create_schedule_exception(
    '20000000-0000-4000-8000-000000000001',
    'skip',
    v_second_entry_date,
    NULL,
    '60000000-0000-4000-8000-000000000004',
    '30000000-0000-4000-8000-000000000001',
    NULL,
    NULL,
    'اختبار قاعدة البيانات: تخطي حصة أسبوعية'
  );

  SELECT a.id, a.allocated_minutes, c.forfeited_minutes, c.remaining_minutes
  INTO v_skip_allocation_id, v_skip_minutes, v_forfeited_minutes, v_remaining_minutes
  FROM public.weekly_entitlement_allocations a
  JOIN public.weekly_entitlement_cycles c
    ON c.id = a.weekly_entitlement_cycle_id
  WHERE c.weekly_schedule_id = '50000000-0000-4000-8000-000000000001'
    AND c.cycle_start = v_test_cycle_start
    AND c.subscriber_id = '30000000-0000-4000-8000-000000000001'
    AND a.allocation_date = v_second_entry_date
    AND a.source_schedule_entry_id = '60000000-0000-4000-8000-000000000004';

  IF v_skip_allocation_id IS NULL
     OR v_skip_minutes <> 0
     OR v_forfeited_minutes <> 15
     OR v_remaining_minutes <> 30
     OR NOT EXISTS (
       SELECT 1
       FROM public.weekly_entitlement_events
       WHERE weekly_entitlement_cycle_id = (
         SELECT c.id FROM public.weekly_entitlement_cycles c
         WHERE c.weekly_schedule_id = '50000000-0000-4000-8000-000000000001'
           AND c.cycle_start = v_test_cycle_start
           AND c.subscriber_id = '30000000-0000-4000-8000-000000000001'
       )
         AND event_type = 'scheduled_item_skipped'
         AND minutes = 15
     ) THEN
    RAISE EXCEPTION 'Skip did not forfeit exactly 15 minutes and reduce the real weekly remainder';
  END IF;

  -- 2. Move: transfer the complete unused weekly allocation to a day with no
  -- recurring schedule entry; its queue item is materialized when that day
  -- is generated, not lost as an invisible ledger-only balance.
  PERFORM public.create_schedule_exception(
    '20000000-0000-4000-8000-000000000001',
    'move',
    v_first_entry_date,
    v_move_target_date,
    '60000000-0000-4000-8000-000000000001',
    '30000000-0000-4000-8000-000000000001',
    NULL,
    30,
    'اختبار قاعدة البيانات: نقل الحصة إلى يوم آخر'
  );

  SELECT a.id INTO v_move_source_allocation_id
  FROM public.weekly_entitlement_allocations a
  JOIN public.weekly_entitlement_cycles c ON c.id = a.weekly_entitlement_cycle_id
  WHERE c.weekly_schedule_id = '50000000-0000-4000-8000-000000000001'
    AND c.cycle_start = v_test_cycle_start
    AND c.subscriber_id = '30000000-0000-4000-8000-000000000001'
    AND a.allocation_date = v_first_entry_date
    AND a.source_schedule_entry_id = '60000000-0000-4000-8000-000000000001';

  SELECT a.id INTO v_move_target_allocation_id
  FROM public.weekly_entitlement_allocations a
  JOIN public.weekly_entitlement_cycles c ON c.id = a.weekly_entitlement_cycle_id
  WHERE c.weekly_schedule_id = '50000000-0000-4000-8000-000000000001'
    AND c.cycle_start = v_test_cycle_start
    AND c.subscriber_id = '30000000-0000-4000-8000-000000000001'
    AND a.allocation_date = v_move_target_date
    AND a.source_schedule_entry_id IS NULL;

  IF v_move_source_allocation_id IS NULL
     OR v_move_target_allocation_id IS NULL
     OR (SELECT allocated_minutes FROM public.weekly_entitlement_allocations
         WHERE id = v_move_source_allocation_id) <> 0
     OR (SELECT allocated_minutes FROM public.weekly_entitlement_allocations
         WHERE id = v_move_target_allocation_id) <> 30 THEN
    RAISE EXCEPTION 'Move did not atomically move the full 30-minute allocation to the target day';
  END IF;

  -- 3. Additional guest session: it is part of the queue and report snapshot,
  -- but never changes the subscriber's weekly quota.
  PERFORM public.create_schedule_exception(
    '20000000-0000-4000-8000-000000000001',
    'add',
    NULL,
    v_move_target_date,
    NULL,
    NULL,
    'ضيف اختبار استثناء الجدول',
    12,
    'اختبار قاعدة البيانات: حصة ضيف إضافية'
  );

  PERFORM public.create_schedule_exception(
    '20000000-0000-4000-8000-000000000001',
    'add',
    NULL,
    v_move_target_date,
    NULL,
    '30000000-0000-4000-8000-000000000001',
    NULL,
    8,
    'اختبار قاعدة البيانات: حصة إضافية لمشترك مسجل'
  );

  -- 4. Adjust: lower the visible queue timer for a later weekly occurrence.
  -- The original weekly ledger balance remains available for a later transfer
  -- or approved reconciliation; no recurring template row is changed.
  PERFORM public.create_schedule_exception(
    '20000000-0000-4000-8000-000000000001',
    'adjust',
    v_adjust_date,
    NULL,
    '60000000-0000-4000-8000-000000000001',
    '30000000-0000-4000-8000-000000000001',
    NULL,
    25,
    'اختبار قاعدة البيانات: تعديل مدة الحصة'
  );

  SELECT a.id INTO v_adjust_allocation_id
  FROM public.weekly_entitlement_allocations a
  JOIN public.weekly_entitlement_cycles c ON c.id = a.weekly_entitlement_cycle_id
  WHERE c.weekly_schedule_id = '50000000-0000-4000-8000-000000000001'
    AND c.cycle_start = v_adjust_cycle_start
    AND c.subscriber_id = '30000000-0000-4000-8000-000000000001'
    AND a.allocation_date = v_adjust_date
    AND a.source_schedule_entry_id = '60000000-0000-4000-8000-000000000001';

  IF v_adjust_allocation_id IS NULL
     OR (SELECT allocated_minutes FROM public.weekly_entitlement_allocations
         WHERE id = v_adjust_allocation_id) <> 30
     OR (SELECT planned_minutes FROM public.schedule_entries
         WHERE id = '60000000-0000-4000-8000-000000000001') <> 30 THEN
    RAISE EXCEPTION 'Duration adjustment mutated the recurring schedule or weekly entitlement balance';
  END IF;

  -- Manager-only authority and append-only history are enforced at the DB
  -- boundary, not merely hidden by the web interface.
  PERFORM set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000002', true);
  v_rejected := false;
  BEGIN
    PERFORM public.create_schedule_exception(
      '20000000-0000-4000-8000-000000000001',
      'skip', v_adjust_date, NULL,
      '60000000-0000-4000-8000-000000000001',
      '30000000-0000-4000-8000-000000000001',
      NULL, NULL, 'يجب رفض صلاحية المشغّل'
    );
  EXCEPTION WHEN insufficient_privilege THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'An operator was allowed to create a manager-only schedule exception';
  END IF;

  SELECT count(*)::integer INTO v_visible_count
  FROM public.schedule_exceptions
  WHERE organization_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  IF v_visible_count <> 0 THEN
    RAISE EXCEPTION 'Operator can read manager-only schedule exception history';
  END IF;

  PERFORM set_config('request.jwt.claim.sub', '10000000-0000-4000-8000-000000000001', true);
  v_rejected := false;
  BEGIN
    UPDATE public.schedule_exceptions
    SET reason = 'محاولة تعديل سجل التدقيق'
    WHERE organization_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  EXCEPTION WHEN insufficient_privilege THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'Direct UPDATE on append-only schedule exception history was allowed';
  END IF;

  v_rejected := false;
  BEGIN
    DELETE FROM public.schedule_exceptions
    WHERE organization_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  EXCEPTION WHEN insufficient_privilege THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'Direct DELETE on append-only schedule exception history was allowed';
  END IF;

  -- Generate all three queues only after exceptions have been recorded.
  -- Skip must omit the old item; move/add must materialize two distinct rows;
  -- adjust must override only the one-date planned duration.
  v_skip_queue_id := public.generate_daily_queue(
    '20000000-0000-4000-8000-000000000001', v_second_entry_date
  );
  SELECT count(*)::integer INTO v_queue_item_count
  FROM public.queue_items
  WHERE daily_queue_id = v_skip_queue_id
    AND subscriber_id = '30000000-0000-4000-8000-000000000001'
    AND schedule_entry_id = '60000000-0000-4000-8000-000000000004';
  IF v_queue_item_count <> 0 THEN
    RAISE EXCEPTION 'Skipped weekly appointment still appeared in the generated daily queue';
  END IF;

  v_move_queue_id := public.generate_daily_queue(
    '20000000-0000-4000-8000-000000000001', v_move_target_date
  );
  SELECT count(*)::integer INTO v_queue_item_count
  FROM public.queue_items
  WHERE daily_queue_id = v_move_queue_id
    AND source_type = 'weekly_reassigned'
    AND weekly_entitlement_allocation_id = v_move_target_allocation_id
    AND planned_minutes = 30;
  SELECT count(*)::integer INTO v_guest_count
  FROM public.queue_items
  WHERE daily_queue_id = v_move_queue_id
    AND source_type = 'additional_guest'
    AND subscriber_name_snapshot = 'ضيف اختبار استثناء الجدول'
    AND planned_minutes = 12;

  SELECT count(*)::integer INTO v_registered_count
  FROM public.queue_items qi
  LEFT JOIN public.branches b
    ON b.id = qi.branch_id
   AND b.organization_id = qi.organization_id
   AND b.pump_id = qi.pump_id
  WHERE qi.daily_queue_id = v_move_queue_id
    AND qi.source_type = 'additional_registered'
    AND qi.subscriber_id = '30000000-0000-4000-8000-000000000001'
    AND qi.planned_minutes = 8
    AND qi.branch_name_snapshot IS NOT DISTINCT FROM b.name;

  IF v_queue_item_count <> 1 OR v_guest_count <> 1 OR v_registered_count <> 1 THEN
    RAISE EXCEPTION 'Moved allocation, one-off guest, or registered additional session was not materialized exactly once with its branch snapshot';
  END IF;

  v_adjust_queue_id := public.generate_daily_queue(
    '20000000-0000-4000-8000-000000000001', v_adjust_date
  );
  SELECT qi.planned_minutes INTO v_planned_minutes
  FROM public.queue_items qi
  WHERE qi.daily_queue_id = v_adjust_queue_id
    AND qi.schedule_entry_id = '60000000-0000-4000-8000-000000000001'
    AND qi.subscriber_id = '30000000-0000-4000-8000-000000000001';
  IF v_planned_minutes <> 25 THEN
    RAISE EXCEPTION 'One-date duration adjustment did not override the queue item: %', v_planned_minutes;
  END IF;

  -- The daily report must describe the adjusted one-date plan (25 minutes),
  -- while the source quota and reusable weekly template remain unchanged.
  SELECT id INTO v_source_id
  FROM public.pump_power_sources
  WHERE pump_id = '20000000-0000-4000-8000-000000000001'
    AND name = 'طاقة شمسية – مزود 1'
    AND is_active;

  v_started_at := (v_adjust_date + time '07:00') AT TIME ZONE 'Asia/Hebron';
  v_ended_at := (v_adjust_date + time '08:00') AT TIME ZONE 'Asia/Hebron';

  v_report := public.save_daily_work_report(
    '20000000-0000-4000-8000-000000000001',
    '10000000-0000-4000-8000-000000000002',
    v_started_at,
    v_ended_at,
    0,
    jsonb_build_array(jsonb_build_object('power_source_id', v_source_id, 'minutes', 60)),
    jsonb_build_array(jsonb_build_object(
      'entry_type', 'weekly',
      'schedule_entry_id', '60000000-0000-4000-8000-000000000001',
      'subscriber_id', '30000000-0000-4000-8000-000000000001',
      'sort_order', 0,
      'manual_minutes', 0,
      'extra_minutes', 0,
      'note', 'اختبار مدة الاستثناء في التقرير اليومي'
    )),
    false,
    NULL
  );

  IF (SELECT scheduled_minutes FROM public.daily_work_report_items
      WHERE daily_work_report_id = v_report.id
        AND weekly_entitlement_allocation_id = v_adjust_allocation_id) <> 25
     OR (SELECT allocated_minutes FROM public.weekly_entitlement_allocations
         WHERE id = v_adjust_allocation_id) <> 30
     OR v_report.status <> 'draft' THEN
    RAISE EXCEPTION 'Daily report did not preserve the one-date adjusted duration separately from weekly quota';
  END IF;

  v_rejected := false;
  BEGIN
    PERFORM public.save_daily_work_report(
      '20000000-0000-4000-8000-000000000001',
      '10000000-0000-4000-8000-000000000002',
      v_started_at,
      v_ended_at,
      0,
      jsonb_build_array(jsonb_build_object('power_source_id', v_source_id, 'minutes', 60)),
      jsonb_build_array(jsonb_build_object(
        'entry_type', 'weekly',
        'schedule_entry_id', '60000000-0000-4000-8000-000000000001',
        'subscriber_id', '30000000-0000-4000-8000-000000000001',
        'sort_order', 0,
        'manual_minutes', 26,
        'extra_minutes', 0
      )),
      false,
      v_report.id
    );
  EXCEPTION WHEN invalid_parameter_value THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'Manual minutes above the adjusted one-date duration were accepted';
  END IF;

  SELECT count(*)::integer INTO v_visible_count
  FROM public.schedule_exceptions
  WHERE organization_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  IF v_visible_count <> 5 THEN
    RAISE EXCEPTION 'Manager exception audit should contain exactly five immutable records, got %', v_visible_count;
  END IF;
END;
$schedule_exception_database_contract$;

RESET ROLE;
