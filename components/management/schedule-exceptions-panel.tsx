import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  ArrowRightLeft,
  CalendarDays,
  CheckCircle2,
  Clock3,
  Plus,
  SkipForward,
} from "lucide-react-native";
import { colors, radius, spacing, typography } from "@/constants/theme";
import {
  weeklySchedulesRepository,
  type CreateScheduleExceptionInput,
  type ScheduleExceptionRecord,
  type WeeklyScheduleDayAllocation,
  type WeeklyScheduleDayEntry,
  type WeeklyScheduleSubscriber,
} from "@/lib/repositories/weekly-schedules";

type ExceptionKind = "skip" | "move" | "add" | "adjust";
type AdditionalKind = "registered" | "guest";

type Props = {
  organizationId: string;
  pumpId: string;
  scheduleId: string;
  weekStartsOn: number;
  subscribers: WeeklyScheduleSubscriber[];
};

function dateInHebron() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Hebron",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function shiftDate(date: string, days: number) {
  const [year, month, day] = date.split("-").map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, "0")}-${String(shifted.getUTCDate()).padStart(2, "0")}`;
}

function weekdayOf(date: string) {
  return new Date(`${date}T12:00:00Z`).getUTCDay() || 7;
}

function cycleStart(date: string, weekStartsOn: number) {
  return shiftDate(date, -((weekdayOf(date) - weekStartsOn + 7) % 7));
}

function validDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const candidate = new Date(Date.UTC(year, month - 1, day));
  return candidate.getUTCFullYear() === year
    && candidate.getUTCMonth() === month - 1
    && candidate.getUTCDate() === day;
}

function exceptionLabel(kind: ScheduleExceptionRecord["exception_kind"]) {
  switch (kind) {
    case "skip": return "تخطي موعد";
    case "move": return "نقل حصة";
    case "adjust": return "تعديل مدة";
    case "add": return "حصة إضافية";
  }
}

function exceptionDateLabel(exception: ScheduleExceptionRecord) {
  if (exception.exception_kind === "move") {
    return `${exception.source_date} ← ${exception.target_date}`;
  }
  return exception.source_date ?? exception.target_date ?? "—";
}

export function ScheduleExceptionsPanel({
  organizationId,
  pumpId,
  scheduleId,
  weekStartsOn,
  subscribers,
}: Props) {
  const [kind, setKind] = useState<ExceptionKind>("skip");
  const [date, setDate] = useState(() => dateInHebron());
  const [targetDate, setTargetDate] = useState(() => shiftDate(dateInHebron(), 1));
  const [entries, setEntries] = useState<WeeklyScheduleDayEntry[]>([]);
  const [allocations, setAllocations] = useState<WeeklyScheduleDayAllocation[]>([]);
  const [history, setHistory] = useState<ScheduleExceptionRecord[]>([]);
  const [selectedEntryId, setSelectedEntryId] = useState("");
  const [plannedMinutes, setPlannedMinutes] = useState("");
  const [reason, setReason] = useState("");
  const [additionalKind, setAdditionalKind] = useState<AdditionalKind>("registered");
  const [subscriberSearch, setSubscriberSearch] = useState("");
  const [selectedSubscriberId, setSelectedSubscriberId] = useState("");
  const [guestName, setGuestName] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const requestSequence = useRef(0);

  const selectedEntry = entries.find((entry) => entry.id === selectedEntryId) ?? null;
  const allocation = allocations.find((item) =>
    item.source_schedule_entry_id === selectedEntryId,
  ) ?? null;
  const currentMinutes = allocation?.allocated_minutes ?? selectedEntry?.planned_minutes ?? 0;
  const availableMinutes = allocation?.available_minutes ?? currentMinutes;
  const selectedSubscriber = subscribers.find((item) => item.id === selectedSubscriberId) ?? null;

  const matchingSubscribers = useMemo(() => {
    const query = subscriberSearch.trim().toLocaleLowerCase();
    const rows = !query ? subscribers : subscribers.filter((subscriber) =>
      subscriber.full_name.toLocaleLowerCase().includes(query)
      || String(subscriber.subscriber_number).includes(query),
    );
    return rows.slice(0, 8);
  }, [subscriberSearch, subscribers]);

  const loadData = useCallback(async () => {
    if (!organizationId || !pumpId || !scheduleId || !validDate(date)) {
      setError("أدخل تاريخًا صحيحًا بصيغة YYYY-MM-DD.");
      setLoading(false);
      return;
    }
    const requestId = ++requestSequence.current;
    setLoading(true);
    setError(null);
    try {
      const [entriesResult, allocationsResult, historyResult] = await Promise.all([
        weeklySchedulesRepository.listEntriesForDay(organizationId, scheduleId, weekdayOf(date)),
        weeklySchedulesRepository.listAllocationsForDay(organizationId, pumpId, date),
        weeklySchedulesRepository.listExceptions(organizationId, pumpId, scheduleId),
      ]);
      if (requestId !== requestSequence.current) return;
      if (entriesResult.error || allocationsResult.error || historyResult.error) {
        throw entriesResult.error ?? allocationsResult.error ?? historyResult.error;
      }
      const entryRows = (entriesResult.data ?? []) as WeeklyScheduleDayEntry[];
      setEntries(entryRows);
      setAllocations((allocationsResult.data ?? []) as WeeklyScheduleDayAllocation[]);
      setHistory((historyResult.data ?? []) as ScheduleExceptionRecord[]);
      setSelectedEntryId((current) =>
        current && entryRows.some((entry) => entry.id === current)
          ? current
          : entryRows[0]?.id ?? "",
      );
    } catch (loadError) {
      console.error("schedule exceptions load failed", loadError);
      if (requestId === requestSequence.current) {
        setError("تعذر تحميل مواعيد اليوم أو سجل الاستثناءات.");
      }
    } finally {
      if (requestId === requestSequence.current) setLoading(false);
    }
  }, [date, organizationId, pumpId, scheduleId]);

  useEffect(() => {
    void loadData();
    return () => { requestSequence.current += 1; };
  }, [loadData]);

  useEffect(() => {
    if (selectedEntry) {
      setPlannedMinutes(String(currentMinutes));
    }
  }, [currentMinutes, selectedEntry]);

  const changeKind = (next: ExceptionKind) => {
    setKind(next);
    setError(null);
    setNotice(null);
    if (next === "move") setTargetDate(shiftDate(date, 1));
    if (next === "adjust" && selectedEntry) setPlannedMinutes(String(currentMinutes));
  };

  const submit = async () => {
    if (saving) return;
    if (!validDate(date)) {
      setError("أدخل التاريخ بصيغة YYYY-MM-DD.");
      return;
    }
    if (date < dateInHebron()) {
      setError("لا يمكن إنشاء استثناء لتاريخ مضى.");
      return;
    }
    if (reason.trim().length < 2) {
      setError("اكتب سبب الاستثناء قبل الحفظ.");
      return;
    }

    let payload: CreateScheduleExceptionInput;
    const minutes = Number(plannedMinutes);
    if (kind === "add") {
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
        setError("مدة الحصة الإضافية يجب أن تكون بين 1 و1440 دقيقة.");
        return;
      }
      if (additionalKind === "registered" && !selectedSubscriber) {
        setError("اختر المشترك المسجل للحصة الإضافية.");
        return;
      }
      if (additionalKind === "guest" && guestName.trim().length < 2) {
        setError("أدخل اسم المستفيد غير المسجل.");
        return;
      }
      payload = {
        pumpId,
        kind: "add",
        targetDate: date,
        subscriberId: additionalKind === "registered" ? selectedSubscriberId : null,
        subscriberName: additionalKind === "guest" ? guestName.trim() : null,
        plannedMinutes: minutes,
        reason: reason.trim(),
      };
    } else {
      if (!selectedEntry) {
        setError("اختر موعدًا من الجدول أولًا.");
        return;
      }
      if (kind === "skip") {
        if (currentMinutes < 1 || availableMinutes !== currentMinutes) {
          setError("لا يمكن تخطي حصة استُهلك جزء منها أو لا يوجد لها رصيد متاح.");
          return;
        }
        payload = {
          pumpId,
          kind: "skip",
          sourceDate: date,
          scheduleEntryId: selectedEntry.id,
          subscriberId: selectedEntry.subscriber_id,
          reason: reason.trim(),
        };
      } else if (kind === "move") {
        if (!validDate(targetDate) || targetDate === date || targetDate < dateInHebron()) {
          setError("أدخل تاريخًا مستهدفًا صحيحًا وغير ماضٍ ومختلفًا عن تاريخ الموعد.");
          return;
        }
        if (cycleStart(targetDate, weekStartsOn) !== cycleStart(date, weekStartsOn)) {
          setError("يجب أن يبقى الموعد المنقول داخل الأسبوع نفسه.");
          return;
        }
        if (currentMinutes < 1 || availableMinutes !== currentMinutes) {
          setError("لا يمكن نقل الحصة بعد استهلاك جزء منها أو نفاد رصيدها.");
          return;
        }
        payload = {
          pumpId,
          kind: "move",
          sourceDate: date,
          targetDate,
          scheduleEntryId: selectedEntry.id,
          subscriberId: selectedEntry.subscriber_id,
          plannedMinutes: currentMinutes,
          reason: reason.trim(),
        };
      } else {
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
          setError("المدة الجديدة يجب أن تكون بين 1 و1440 دقيقة.");
          return;
        }
        payload = {
          pumpId,
          kind: "adjust",
          sourceDate: date,
          scheduleEntryId: selectedEntry.id,
          subscriberId: selectedEntry.subscriber_id,
          plannedMinutes: minutes,
          reason: reason.trim(),
        };
      }
    }

    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const result = await weeklySchedulesRepository.createException(payload);
      if (result.error) throw result.error;
      setReason("");
      setNotice("تم حفظ الاستثناء وسُجّل سببه في سجل التدقيق.");
      await loadData();
    } catch (saveError) {
      console.error("schedule exception create failed", saveError);
      const message = saveError instanceof Error ? saveError.message : "";
      setError(message
        ? `تعذر الحفظ: ${message}`
        : "تعذر حفظ الاستثناء. قد يكون الطابور قد وُلّد بالفعل أو لم يعد الرصيد متاحًا.");
    } finally {
      setSaving(false);
    }
  };

  const tabs: { value: ExceptionKind; label: string }[] = [
    { value: "skip", label: "تخطي" },
    { value: "move", label: "نقل" },
    { value: "adjust", label: "تعديل المدة" },
    { value: "add", label: "إضافة حصة" },
  ];

  return (
    <View style={styles.card}>
      <View style={styles.heading}>
        <View style={styles.headingIcon}><CalendarDays size={18} color={colors.brand.primary} /></View>
        <View style={styles.headingText}>
          <Text style={styles.title}>استثناءات الجدول لمرة واحدة</Text>
          <Text style={styles.helper}>لا تعدّل الجدول المتكرر؛ تُسجّل التغييرات مع السبب وتُطبّق عند توليد الطابور.</Text>
        </View>
      </View>

      <View style={styles.field}>
        <Text style={styles.label}>تاريخ الموعد / الحصة الإضافية</Text>
        <TextInput
          value={date}
          onChangeText={(value) => setDate(value.trim())}
          placeholder="YYYY-MM-DD"
          autoCapitalize="none"
          style={styles.input}
        />
      </View>

      <View style={styles.tabs}>
        {tabs.map((tab) => (
          <Pressable
            key={tab.value}
            onPress={() => changeKind(tab.value)}
            style={[styles.tab, kind === tab.value && styles.tabSelected]}
          >
            <Text style={[styles.tabText, kind === tab.value && styles.tabTextSelected]}>{tab.label}</Text>
          </Pressable>
        ))}
      </View>

      {kind !== "add" ? (
        <View style={styles.field}>
          <Text style={styles.label}>الموعد الأسبوعي الذي سيُطبّق عليه الاستثناء</Text>
          {loading ? <ActivityIndicator color={colors.brand.primary} /> : entries.length === 0 ? (
            <Text style={styles.empty}>لا توجد مواعيد أسبوعية لهذا اليوم في الإصدار النشط.</Text>
          ) : entries.map((entry) => {
            const subscriber = Array.isArray(entry.subscribers) ? entry.subscribers[0] : entry.subscribers;
            if (!subscriber) return null;
            const entryAllocation = allocations.find((item) => item.source_schedule_entry_id === entry.id);
            const selected = entry.id === selectedEntryId;
            const minutes = entryAllocation?.allocated_minutes ?? entry.planned_minutes;
            return (
              <Pressable
                key={entry.id}
                onPress={() => setSelectedEntryId(entry.id)}
                style={[styles.entry, selected && styles.entrySelected]}
              >
                <View style={styles.entryDetails}>
                  <Text style={styles.entryName}>{subscriber.full_name}</Text>
                  <Text style={styles.entryMeta}>
                    رقم {String(subscriber.subscriber_number).padStart(6, "0")} · {minutes} دقيقة بالتخصيص
                  </Text>
                </View>
                <View style={[styles.selectDot, selected && styles.selectDotActive]} />
              </Pressable>
            );
          })}
        </View>
      ) : (
        <View style={styles.field}>
          <Text style={styles.label}>نوع الحصة الإضافية</Text>
          <View style={styles.inlineChoices}>
            <Pressable onPress={() => setAdditionalKind("registered")}
              style={[styles.choice, additionalKind === "registered" && styles.choiceSelected]}>
              <Text style={[styles.choiceText, additionalKind === "registered" && styles.choiceTextSelected]}>مشترك مسجل</Text>
            </Pressable>
            <Pressable onPress={() => setAdditionalKind("guest")}
              style={[styles.choice, additionalKind === "guest" && styles.choiceSelected]}>
              <Text style={[styles.choiceText, additionalKind === "guest" && styles.choiceTextSelected]}>مستفيد غير مسجل</Text>
            </Pressable>
          </View>
          {additionalKind === "registered" ? (
            <>
              <TextInput value={subscriberSearch} onChangeText={setSubscriberSearch}
                placeholder="ابحث باسم المشترك أو رقمه" style={styles.input} />
              {matchingSubscribers.map((subscriber) => (
                <Pressable key={subscriber.id} onPress={() => setSelectedSubscriberId(subscriber.id)}
                  style={[styles.entry, selectedSubscriberId === subscriber.id && styles.entrySelected]}>
                  <View style={styles.entryDetails}>
                    <Text style={styles.entryName}>{subscriber.full_name}</Text>
                    <Text style={styles.entryMeta}>رقم {String(subscriber.subscriber_number).padStart(6, "0")}</Text>
                  </View>
                  <View style={[styles.selectDot, selectedSubscriberId === subscriber.id && styles.selectDotActive]} />
                </Pressable>
              ))}
              {selectedSubscriber ? <Text style={styles.helper}>المحدد: {selectedSubscriber.full_name}</Text> : null}
            </>
          ) : (
            <TextInput value={guestName} onChangeText={setGuestName}
              placeholder="اسم المستفيد" style={styles.input} />
          )}
        </View>
      )}

      {kind === "move" ? (
        <View style={styles.field}>
          <Text style={styles.label}>تاريخ النقل داخل الأسبوع نفسه</Text>
          <TextInput value={targetDate} onChangeText={setTargetDate}
            placeholder="YYYY-MM-DD" autoCapitalize="none" style={styles.input} />
          <Text style={styles.helper}>
            سينقل النظام كامل الرصيد غير المستهلك ({currentMinutes} دقيقة). لا يمكن النقل بعد بدء الحصة، أو إلى أسبوع آخر.
          </Text>
        </View>
      ) : null}

      {kind === "adjust" || kind === "add" ? (
        <View style={styles.field}>
          <Text style={styles.label}>{kind === "add" ? "مدة الحصة الإضافية بالدقائق" : "المدة الجديدة بالدقائق"}</Text>
          <View style={styles.durationRow}>
            <Clock3 size={17} color={colors.text.secondary} />
            <TextInput value={plannedMinutes} onChangeText={(value) => setPlannedMinutes(value.replace(/[^0-9]/g, ""))}
              keyboardType="number-pad" placeholder="مثال: 30" style={[styles.input, styles.durationInput]} />
          </View>
          {kind === "adjust" ? (
            <Text style={styles.helper}>عند زيادة المدة، تُنقل الزيادة من رصيد أيام لاحقة غير مستهلكة في الدورة نفسها.</Text>
          ) : null}
        </View>
      ) : null}

      {kind === "skip" ? (
        <Text style={styles.warning}>
          سيتم إلغاء تخصيص هذا اليوم ({currentMinutes} دقيقة) واحتسابها ضمن الدقائق المتنازل عنها، ولن تُرحّل إلى أسبوع آخر.
        </Text>
      ) : null}

      <View style={styles.field}>
        <Text style={styles.label}>سبب الاستثناء (إلزامي)</Text>
        <TextInput value={reason} onChangeText={setReason}
          placeholder="اكتب سببًا واضحًا للتعديل" multiline style={[styles.input, styles.reasonInput]} />
      </View>

      {error ? <Text style={styles.error}>{error}</Text> : null}
      {notice ? <Text style={styles.notice}>{notice}</Text> : null}

      <Pressable disabled={saving || loading} onPress={() => void submit()}
        style={[styles.submit, (saving || loading) && styles.disabled]}>
        {saving ? <ActivityIndicator color="#fff" /> : kind === "move" ? (
          <ArrowRightLeft size={17} color="#fff" />
        ) : kind === "skip" ? (
          <SkipForward size={17} color="#fff" />
        ) : kind === "add" ? (
          <Plus size={17} color="#fff" />
        ) : (
          <Clock3 size={17} color="#fff" />
        )}
        <Text style={styles.submitText}>حفظ الاستثناء</Text>
      </Pressable>

      <View style={styles.history}>
        <View style={styles.historyHeading}>
          <CheckCircle2 size={16} color={colors.status.success.text} />
          <Text style={styles.label}>سجل الاستثناءات المسجلة</Text>
        </View>
        {history.length === 0 ? (
          <Text style={styles.empty}>لا توجد استثناءات لهذا الإصدار حتى الآن.</Text>
        ) : history.slice(0, 8).map((exception) => (
          <View key={exception.id} style={styles.historyItem}>
            <View style={styles.entryDetails}>
              <Text style={styles.entryName}>{exceptionLabel(exception.exception_kind)} · {exception.subscriber_name_snapshot}</Text>
              <Text style={styles.entryMeta}>{exceptionDateLabel(exception)} · {exception.planned_minutes} دقيقة</Text>
              <Text style={styles.entryMeta}>{exception.reason}</Text>
            </View>
          </View>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: colors.background.surface, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, padding: spacing.md, gap: spacing.sm },
  heading: { flexDirection: "row-reverse", alignItems: "center", gap: spacing.sm },
  headingIcon: { width: 38, height: 38, borderRadius: radius.md, backgroundColor: colors.background.subtle, alignItems: "center", justifyContent: "center" },
  headingText: { flex: 1, alignItems: "flex-end", gap: 3 },
  title: { color: colors.text.primary, fontSize: typography.fontSize.md, fontFamily: typography.fontFamily.bold, textAlign: "right" },
  helper: { color: colors.text.secondary, fontSize: typography.fontSize.xs, fontFamily: typography.fontFamily.regular, lineHeight: 19, textAlign: "right" },
  field: { gap: spacing.xs },
  label: { color: colors.text.primary, fontSize: typography.fontSize.xs, fontFamily: typography.fontFamily.medium, textAlign: "right" },
  input: { minHeight: 42, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: spacing.sm, color: colors.text.primary, backgroundColor: colors.background.surface, fontFamily: typography.fontFamily.regular, textAlign: "right" },
  tabs: { flexDirection: "row-reverse", flexWrap: "wrap", gap: spacing.xs },
  tab: { flexGrow: 1, minHeight: 38, paddingHorizontal: spacing.sm, borderRadius: radius.md, alignItems: "center", justifyContent: "center", backgroundColor: colors.background.subtle, borderWidth: 1, borderColor: colors.border },
  tabSelected: { backgroundColor: colors.brand.primary, borderColor: colors.brand.primary },
  tabText: { color: colors.text.secondary, fontSize: typography.fontSize.xs, fontFamily: typography.fontFamily.medium },
  tabTextSelected: { color: colors.text.inverse },
  entry: { flexDirection: "row-reverse", alignItems: "center", gap: spacing.sm, padding: spacing.sm, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.background.surface },
  entrySelected: { borderColor: colors.brand.primary, backgroundColor: colors.background.subtle },
  entryDetails: { flex: 1, alignItems: "flex-end", gap: 2 },
  entryName: { color: colors.text.primary, fontSize: typography.fontSize.sm, fontFamily: typography.fontFamily.bold, textAlign: "right" },
  entryMeta: { color: colors.text.secondary, fontSize: typography.fontSize.xs, fontFamily: typography.fontFamily.regular, textAlign: "right" },
  selectDot: { width: 17, height: 17, borderRadius: radius.pill, borderWidth: 1.5, borderColor: colors.border },
  selectDotActive: { borderWidth: 5, borderColor: colors.brand.primary },
  empty: { color: colors.text.secondary, fontSize: typography.fontSize.xs, fontFamily: typography.fontFamily.regular, textAlign: "right", paddingVertical: spacing.xs },
  inlineChoices: { flexDirection: "row-reverse", gap: spacing.xs },
  choice: { flex: 1, padding: spacing.sm, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, alignItems: "center" },
  choiceSelected: { borderColor: colors.brand.primary, backgroundColor: colors.background.subtle },
  choiceText: { color: colors.text.secondary, fontSize: typography.fontSize.xs, fontFamily: typography.fontFamily.medium },
  choiceTextSelected: { color: colors.brand.primary },
  durationRow: { flexDirection: "row-reverse", alignItems: "center", gap: spacing.xs },
  durationInput: { flex: 1 },
  reasonInput: { minHeight: 76, textAlignVertical: "top", paddingTop: spacing.sm },
  warning: { color: colors.status.warning.text, backgroundColor: colors.status.warning.background, padding: spacing.sm, borderRadius: radius.md, fontSize: typography.fontSize.xs, fontFamily: typography.fontFamily.medium, textAlign: "right", lineHeight: 19 },
  error: { color: colors.status.danger.text, backgroundColor: colors.status.danger.background, padding: spacing.sm, borderRadius: radius.md, fontSize: typography.fontSize.xs, fontFamily: typography.fontFamily.medium, textAlign: "right" },
  notice: { color: colors.status.success.text, backgroundColor: colors.status.success.background, padding: spacing.sm, borderRadius: radius.md, fontSize: typography.fontSize.xs, fontFamily: typography.fontFamily.medium, textAlign: "right" },
  submit: { minHeight: 48, backgroundColor: colors.brand.primary, borderRadius: radius.md, flexDirection: "row-reverse", justifyContent: "center", alignItems: "center", gap: spacing.xs },
  submitText: { color: "#fff", fontSize: typography.fontSize.sm, fontFamily: typography.fontFamily.bold },
  disabled: { opacity: 0.45 },
  history: { borderTopWidth: 1, borderTopColor: colors.border, paddingTop: spacing.sm, gap: spacing.xs },
  historyHeading: { flexDirection: "row-reverse", alignItems: "center", gap: spacing.xs },
  historyItem: { borderBottomWidth: 1, borderBottomColor: colors.border, paddingVertical: spacing.xs },
});
