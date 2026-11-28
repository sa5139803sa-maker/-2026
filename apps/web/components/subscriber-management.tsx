"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Archive, Check, LoaderCircle, RefreshCw, Search, UserPlus, UsersRound } from "lucide-react";
import {
  archiveOrganizationSubscriber,
  createOrganizationSubscriber,
  reassignOrganizationSubscriberOperator,
  updateOrganizationSubscriber,
} from "@/app/organization/actions";
import { normalizeSubscriberPhoneDigits } from "@/lib/subscriber-management-rules";

type PumpOption = { id: string; name: string; code: string | null };
type BranchOption = { id: string; name: string; pump_id: string; is_active: boolean };
type Assignment = { user_id: string; pump_id: string };
type Employee = {
  id: string;
  display_name: string;
  username: string | null;
  role: "manager" | "operator" | "collector" | "supervisor";
  must_change_password: boolean;
};
type Subscriber = {
  id: string;
  subscriber_number: number | null;
  full_name: string;
  phone: string;
  pump_id: string | null;
  branch_id: string | null;
  operator_id: string | null;
  is_active: boolean;
};

type Props = {
  subscribers: Subscriber[];
  pumps: PumpOption[];
  branches: BranchOption[];
  assignments: Assignment[];
};

function employeeLabel(employee: Employee): string {
  return employee.username
    ? employee.display_name + " · " + employee.username
    : employee.display_name;
}

export function SubscriberManagement({ subscribers, pumps, branches, assignments }: Props) {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [loadingEmployees, setLoadingEmployees] = useState(true);
  const [employeeError, setEmployeeError] = useState<string | null>(null);
  const [pumpId, setPumpId] = useState(pumps[0]?.id ?? "");
  const [operatorId, setOperatorId] = useState("");
  const [branchId, setBranchId] = useState("");
  const [query, setQuery] = useState("");
  const [pumpFilter, setPumpFilter] = useState("all");
  const [status, setStatus] = useState<"all" | "active" | "inactive">("all");

  useEffect(() => {
    let mounted = true;
    async function loadEmployees() {
      setLoadingEmployees(true);
      setEmployeeError(null);
      try {
        const response = await fetch("/api/admin/accounts", {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "list_users" }),
        });
        const result: unknown = await response.json().catch(() => null);
        if (!response.ok || !result || typeof result !== "object" || !("users" in result)) {
          const message = result && typeof result === "object" && "error" in result
            && typeof result.error === "string" ? result.error : "تعذر تحميل حسابات موظفي المؤسسة.";
          throw new Error(message);
        }
        const list = Array.isArray(result.users) ? result.users as Employee[] : [];
        if (mounted) setEmployees(list);
      } catch (error) {
        if (mounted) setEmployeeError(error instanceof Error ? error.message : "تعذر تحميل الموظفين.");
      } finally {
        if (mounted) setLoadingEmployees(false);
      }
    }
    void loadEmployees();
    return () => { mounted = false; };
  }, []);

  const activeOperators = useMemo(
    () => employees.filter((employee) =>
      employee.role === "operator" && !employee.must_change_password
    ),
    [employees],
  );

  const operatorsByPump = useMemo(() => {
    const map = new Map<string, Employee[]>();
    for (const assignment of assignments) {
      const employee = activeOperators.find((item) => item.id === assignment.user_id);
      if (!employee) continue;
      const current = map.get(assignment.pump_id) ?? [];
      if (!current.some((item) => item.id === employee.id)) current.push(employee);
      map.set(assignment.pump_id, current);
    }
    return map;
  }, [assignments, activeOperators]);

  const createOperators = operatorsByPump.get(pumpId) ?? [];
  const createBranches = branches.filter((branch) => branch.pump_id === pumpId && branch.is_active);

  useEffect(() => {
    if (!createOperators.some((operator) => operator.id === operatorId)) {
      setOperatorId(createOperators[0]?.id ?? "");
    }
  }, [createOperators, operatorId]);

  useEffect(() => {
    if (branchId && !createBranches.some((branch) => branch.id === branchId)) {
      setBranchId("");
    }
  }, [createBranches, branchId]);

  const visibleSubscribers = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    return subscribers.filter((subscriber) => {
      const matchesStatus = status === "all"
        || (status === "active" && subscriber.is_active)
        || (status === "inactive" && !subscriber.is_active);
      const matchesPump = pumpFilter === "all" || subscriber.pump_id === pumpFilter;
      const matchesQuery = !normalized
        || subscriber.full_name.toLocaleLowerCase().includes(normalized)
        || String(subscriber.subscriber_number ?? "").includes(normalized);
      return matchesStatus && matchesPump && matchesQuery;
    });
  }, [subscribers, query, pumpFilter, status]);

  function handleCreateSubmit(event: FormEvent<HTMLFormElement>) {
    if (!pumpId || !operatorId) {
      event.preventDefault();
      setEmployeeError("يجب تعيين مشغّل مسؤول للغطاس قبل إضافة المشترك.");
    }
  }

  return (
    <div className="subscriber-management">
      <section className="surface-card subscriber-create-card">
        <div className="section-heading">
          <div>
            <h2>إضافة مشترك جديد</h2>
            <p>يُنشأ رقم الاشتراك تلقائيًا، ويجب تعيين مشغّل مسؤول من المشغّلين المعيّنين للغطاس نفسه.</p>
          </div>
          <span className="badge"><UserPlus size={13} /> تسجيل مشترك</span>
        </div>

        <form action={createOrganizationSubscriber} onSubmit={handleCreateSubmit} className="subscriber-create-form">
          <label className="field">
            <span>اسم المشترك</span>
            <input name="fullName" required minLength={2} maxLength={120} placeholder="الاسم الكامل" />
          </label>
          <label className="field">
            <span>رقم الهاتف</span>
            <input name="phone" required inputMode="tel" maxLength={30} placeholder="059xxxxxxx" />
          </label>
          <label className="field">
            <span>الغطاس</span>
            <select name="pumpId" required value={pumpId} onChange={(event) => setPumpId(event.target.value)}>
              <option value="">اختر الغطاس</option>
              {pumps.map((pump) => <option key={pump.id} value={pump.id}>{pump.name} · {pump.code}</option>)}
            </select>
          </label>
          <label className="field">
            <span>المشغّل المسؤول</span>
            <select name="operatorId" required value={operatorId} onChange={(event) => setOperatorId(event.target.value)} disabled={loadingEmployees || createOperators.length === 0}>
              <option value="">اختر المشغّل</option>
              {createOperators.map((operator) => <option key={operator.id} value={operator.id}>{employeeLabel(operator)}</option>)}
            </select>
            {!loadingEmployees && createOperators.length === 0
              ? <small className="field-error">لا يوجد مشغّل معيّن لهذا الغطاس. عيّن مشغّلًا أولًا من إدارة الحسابات والتكليفات.</small>
              : null}
          </label>
          <label className="field">
            <span>التفرّع (اختياري)</span>
            <select name="branchId" value={branchId} onChange={(event) => setBranchId(event.target.value)} disabled={!pumpId || createBranches.length === 0}>
              <option value="">دون تفرّع</option>
              {createBranches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
            </select>
          </label>
          <div className="subscriber-create-submit">
            <button className="primary-button" type="submit" disabled={loadingEmployees || !pumpId || !operatorId}>
              <UserPlus size={16} /> إضافة المشترك
            </button>
          </div>
        </form>

        {loadingEmployees ? <div className="inline-muted"><LoaderCircle size={14} /> جارٍ تحميل المشغّلين...</div> : null}
        {employeeError ? <div className="error" role="alert">{employeeError}</div> : null}
      </section>

      <section className="surface-card subscriber-directory">
        <div className="section-heading">
          <div><h2>سجل المشتركين</h2><p>تعديل بيانات الاتصال والتفرّع، أرشفة السجل، أو نقل المسؤولية مع تسجيل السبب.</p></div>
          <span className="badge"><UsersRound size={13} /> {visibleSubscribers.length} سجل</span>
        </div>

        <div className="subscriber-directory-filters">
          <label className="field search-field">
            <span>بحث بالاسم أو رقم الاشتراك</span>
            <div className="search-input-wrap"><Search size={15} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="اكتب الاسم أو الرقم" /></div>
          </label>
          <label className="field">
            <span>الغطاس</span>
            <select value={pumpFilter} onChange={(event) => setPumpFilter(event.target.value)}>
              <option value="all">كل الغواطس</option>
              {pumps.map((pump) => <option key={pump.id} value={pump.id}>{pump.name}</option>)}
            </select>
          </label>
          <label className="field">
            <span>حالة الاشتراك</span>
            <select value={status} onChange={(event) => setStatus(event.target.value as typeof status)}>
              <option value="all">كل الحالات</option>
              <option value="active">نشط</option>
              <option value="inactive">مؤرشف</option>
            </select>
          </label>
        </div>

        <div className="subscriber-records">
          {visibleSubscribers.map((subscriber) => {
            const pump = pumps.find((item) => item.id === subscriber.pump_id);
            const branch = branches.find((item) => item.id === subscriber.branch_id);
            const responsible = employees.find((item) => item.id === subscriber.operator_id);
            const pumpOperators = subscriber.pump_id ? operatorsByPump.get(subscriber.pump_id) ?? [] : [];
            const currentOperator = pumpOperators.find((item) => item.id === subscriber.operator_id);
            const availableBranches = branches.filter((item) => item.pump_id === subscriber.pump_id && (item.is_active || item.id === subscriber.branch_id));
            return (
              <article className="subscriber-record" key={subscriber.id}>
                <div className="subscriber-record-heading">
                  <div className="subscriber-record-main">
                    <div className="subscriber-number">#{subscriber.subscriber_number ?? "—"}</div>
                    <div>
                      <strong>{subscriber.full_name}</strong>
                      <span className="subline" dir="ltr">•••• {normalizeSubscriberPhoneDigits(subscriber.phone).slice(-4)}</span>
                    </div>
                  </div>
                  <span className={`pump-status ${subscriber.is_active ? "pump-status-active" : ""}`}>
                    {subscriber.is_active ? "نشط" : "مؤرشف"}
                  </span>
                </div>

                <div className="subscriber-record-meta">
                  <span><b>الغطاس:</b> {pump?.name ?? "غير محدد"}</span>
                  <span><b>التفرّع:</b> {branch?.name ?? "دون تفرّع"}</span>
                  <span><b>المسؤول:</b> {responsible?.display_name ?? "غير معروف"}</span>
                  <span><b>الهاتف:</b> <span dir="ltr">{normalizeSubscriberPhoneDigits(subscriber.phone).slice(0, 3)}••••{subscriber.phone.replace(/\D/g, "").slice(-2)}</span></span>
                </div>

                <details className="subscriber-edit-details">
                  <summary>إدارة بيانات المشترك</summary>
                  <div className="subscriber-action-grid">
                    <form action={updateOrganizationSubscriber} className="subscriber-edit-form">
                      <input type="hidden" name="subscriberId" value={subscriber.id} />
                      <label className="field">
                        <span>اسم المشترك</span>
                        <input name="fullName" defaultValue={subscriber.full_name} required minLength={2} maxLength={120} />
                      </label>
                      <label className="field">
                        <span>الهاتف</span>
                        <input name="phone" defaultValue={subscriber.phone} required inputMode="tel" maxLength={30} />
                      </label>
                      <label className="field">
                        <span>التفرّع</span>
                        <select name="branchId" defaultValue={subscriber.branch_id ?? ""}>
                          <option value="">دون تفرّع</option>
                          {availableBranches.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                        </select>
                      </label>
                      <button className="secondary-button" type="submit"><Check size={14} /> حفظ البيانات</button>
                    </form>

                    <form action={reassignOrganizationSubscriberOperator} className="subscriber-reassign-form">
                      <input type="hidden" name="subscriberId" value={subscriber.id} />
                      <label className="field">
                        <span>المشغّل المسؤول</span>
                        <select name="operatorId" defaultValue={subscriber.operator_id ?? ""} required disabled={loadingEmployees || pumpOperators.length === 0}>
                          {pumpOperators.map((operator) => <option key={operator.id} value={operator.id}>{employeeLabel(operator)}</option>)}
                        </select>
                      </label>
                      <label className="field">
                        <span>سبب نقل المسؤولية</span>
                        <input name="reason" required minLength={2} maxLength={240} placeholder="اكتب سبب تغيير المشغّل" />
                      </label>
                      <button className="secondary-button" type="submit" disabled={loadingEmployees || !currentOperator || pumpOperators.length < 2}>
                        <RefreshCw size={14} /> نقل المسؤولية
                      </button>
                      {pumpOperators.length < 2 ? <small className="field-hint">لا يوجد مشغّل آخر معيّن لهذا الغطاس.</small> : null}
                    </form>

                    <form action={archiveOrganizationSubscriber} className="subscriber-archive-form">
                      <input type="hidden" name="subscriberId" value={subscriber.id} />
                      <button className="danger-button" type="submit" disabled={!subscriber.is_active}>
                        <Archive size={14} /> أرشفة المشترك دون حذف سجله
                      </button>
                    </form>
                  </div>
                </details>
              </article>
            );
          })}
          {visibleSubscribers.length === 0 ? (
            <div className="empty-state">
              <UsersRound size={26} />
              <strong>لا توجد نتائج</strong>
              <p>جرّب تعديل عبارة البحث أو حالة الاشتراك.</p>
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}
