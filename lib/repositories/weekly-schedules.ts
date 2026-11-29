import { supabase } from "@/lib/supabase";

export type WeeklyScheduleStatus = "draft" | "active" | "archived";

export type ScheduleExceptionKind = "skip" | "move" | "add" | "adjust";

export type ScheduleExceptionRecord = {
  id: string;
  organization_id: string;
  pump_id: string;
  weekly_schedule_id: string;
  exception_kind: ScheduleExceptionKind;
  source_date: string | null;
  target_date: string | null;
  schedule_entry_id: string | null;
  subscriber_id: string | null;
  subscriber_name_snapshot: string;
  branch_id: string | null;
  source_type: "weekly" | "weekly_reassigned" | "additional_registered" | "additional_guest";
  planned_minutes: number;
  reason: string;
  actor_id: string;
  created_at: string;
};

export type CreateScheduleExceptionInput = {
  pumpId: string;
  kind: ScheduleExceptionKind;
  sourceDate?: string | null;
  targetDate?: string | null;
  scheduleEntryId?: string | null;
  subscriberId?: string | null;
  subscriberName?: string | null;
  plannedMinutes?: number | null;
  reason: string;
};

export type WeeklySchedulePump = {
  id: string;
  name: string;
  code: string;
  status: "active" | "paused" | "maintenance" | "inactive";
};

export type WeeklyScheduleSubscriber = {
  id: string;
  full_name: string;
  subscriber_number: number;
  weekly_quota_minutes: number | null;
  default_weekday: number | null;
};

export type WeeklyScheduleDayEntry = {
  id: string;
  subscriber_id: string;
  weekday: number;
  sort_order: number;
  planned_minutes: number;
  subscribers: {
    id: string;
    full_name: string;
    subscriber_number: number;
    branch_id: string | null;
  } | {
    id: string;
    full_name: string;
    subscriber_number: number;
    branch_id: string | null;
  }[];
};

export type WeeklyScheduleDayAllocation = {
  source_schedule_entry_id: string | null;
  allocated_minutes: number;
  consumed_minutes: number;
  available_minutes: number;
};

export type WeeklyScheduleVersion = {
  id: string;
  pump_id: string;
  name: string;
  effective_from: string;
  effective_to: string | null;
  week_starts_on: number;
  status: WeeklyScheduleStatus;
  created_at: string;
};

export type WeeklyScheduleAllocation = {
  weekday: number;
  planned_minutes: number;
};

export type WeeklyScheduleMember = {
  subscriber_id: string;
  weekly_quota_minutes: number;
  default_weekday: number;
  allocations: WeeklyScheduleAllocation[];
};

export type WeeklyScheduleDraftPayload = {
  subscriber_id: string;
  weekly_quota_minutes: number;
  default_weekday: number;
  allocations: WeeklyScheduleAllocation[];
};

export const weeklySchedulesRepository = {
  listPumps(organizationId: string) {
    return supabase
      .from("pumps")
      .select("id,name,code,status")
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: true });
  },

  listActiveSubscribers(organizationId: string, pumpId: string) {
    return supabase
      .from("subscribers")
      .select("id,full_name,subscriber_number,weekly_quota_minutes,default_weekday")
      .eq("organization_id", organizationId)
      .eq("pump_id", pumpId)
      .eq("is_active", true)
      .order("subscriber_number", { ascending: true });
  },

  listScheduleVersions(organizationId: string, pumpId: string) {
    return supabase
      .from("weekly_schedules")
      .select("id,pump_id,name,effective_from,effective_to,week_starts_on,status,created_at")
      .eq("organization_id", organizationId)
      .eq("pump_id", pumpId)
      .order("effective_from", { ascending: false })
      .order("created_at", { ascending: false });
  },

  async loadScheduleMembers(organizationId: string, scheduleId: string) {
    const [membersResult, entriesResult] = await Promise.all([
      supabase
        .from("weekly_schedule_subscribers")
        .select("subscriber_id,weekly_quota_minutes,default_weekday")
        .eq("organization_id", organizationId)
        .eq("weekly_schedule_id", scheduleId),
      supabase
        .from("schedule_entries")
        .select("subscriber_id,weekday,planned_minutes")
        .eq("organization_id", organizationId)
        .eq("weekly_schedule_id", scheduleId)
        .order("weekday", { ascending: true })
        .order("sort_order", { ascending: true }),
    ]);

    const error = membersResult.error ?? entriesResult.error;
    if (error) return { data: null, error };

    const allocationsBySubscriber = new Map<string, WeeklyScheduleAllocation[]>();
    for (const entry of entriesResult.data ?? []) {
      const list = allocationsBySubscriber.get(entry.subscriber_id) ?? [];
      list.push({ weekday: entry.weekday, planned_minutes: entry.planned_minutes });
      allocationsBySubscriber.set(entry.subscriber_id, list);
    }

    const members: WeeklyScheduleMember[] = (membersResult.data ?? []).map((member) => ({
      subscriber_id: member.subscriber_id,
      weekly_quota_minutes: member.weekly_quota_minutes,
      default_weekday: member.default_weekday,
      allocations: allocationsBySubscriber.get(member.subscriber_id) ?? [],
    }));
    return { data: members, error: null };
  },

  listEntriesForDay(organizationId: string, scheduleId: string, weekday: number) {
    return supabase
      .from("schedule_entries")
      .select("id,subscriber_id,weekday,sort_order,planned_minutes,subscribers(id,full_name,subscriber_number,branch_id)")
      .eq("organization_id", organizationId)
      .eq("weekly_schedule_id", scheduleId)
      .eq("weekday", weekday)
      .order("sort_order", { ascending: true });
  },

  listAllocationsForDay(organizationId: string, pumpId: string, date: string) {
    return supabase
      .from("weekly_entitlement_allocations")
      .select("source_schedule_entry_id,allocated_minutes,consumed_minutes,available_minutes")
      .eq("organization_id", organizationId)
      .eq("pump_id", pumpId)
      .eq("allocation_date", date);
  },

  listExceptions(organizationId: string, pumpId: string, scheduleId: string) {
    return supabase
      .from("schedule_exceptions")
      .select("id,organization_id,pump_id,weekly_schedule_id,exception_kind,source_date,target_date,schedule_entry_id,subscriber_id,subscriber_name_snapshot,branch_id,source_type,planned_minutes,reason,actor_id,created_at")
      .eq("organization_id", organizationId)
      .eq("pump_id", pumpId)
      .eq("weekly_schedule_id", scheduleId)
      .order("created_at", { ascending: false });
  },

  createException(args: CreateScheduleExceptionInput) {
    return supabase.rpc("create_schedule_exception", {
      p_pump_id: args.pumpId,
      p_kind: args.kind,
      p_source_date: args.sourceDate ?? null,
      p_target_date: args.targetDate ?? null,
      p_schedule_entry_id: args.scheduleEntryId ?? null,
      p_subscriber_id: args.subscriberId ?? null,
      p_subscriber_name: args.subscriberName ?? null,
      p_planned_minutes: args.plannedMinutes ?? null,
      p_reason: args.reason.trim(),
    });
  },

  saveDraft(args: {
    scheduleId?: string | null;
    pumpId: string;
    name: string;
    effectiveFrom: string;
    effectiveTo?: string | null;
    weekStartsOn: number;
    subscribers: WeeklyScheduleDraftPayload[];
  }) {
    return supabase.rpc("save_weekly_schedule_draft", {
      p_schedule_id: args.scheduleId ?? null,
      p_pump_id: args.pumpId,
      p_name: args.name,
      p_effective_from: args.effectiveFrom,
      p_effective_to: args.effectiveTo ?? null,
      p_week_starts_on: args.weekStartsOn,
      p_subscribers: args.subscribers,
    });
  },

  activate(scheduleId: string) {
    return supabase.rpc("activate_weekly_schedule", {
      p_schedule_id: scheduleId,
    });
  },

  deleteDraft(organizationId: string, scheduleId: string) {
    return supabase
      .from("weekly_schedules")
      .delete()
      .eq("organization_id", organizationId)
      .eq("id", scheduleId)
      .eq("status", "draft");
  },
};
