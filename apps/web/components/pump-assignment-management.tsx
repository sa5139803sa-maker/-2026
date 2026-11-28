"use client";

import { useEffect, useMemo, useState } from "react";
import { LoaderCircle, Plus, ShieldCheck, Trash2, UserCog, UsersRound } from "lucide-react";
import {
  createOrganizationPumpAssignment,
  deleteOrganizationPumpAssignment,
} from "@/app/organization/actions";

type PumpOption = { id: string; name: string; code: string };
type Assignment = {
  id: string;
  pump_id: string;
  user_id: string;
  assignment_role: "operator" | "collector" | "supervisor";
  created_at: string;
};
type Employee = {
  id: string;
  display_name: string;
  username: string | null;
  role: "manager" | "operator" | "collector" | "supervisor";
  must_change_password: boolean;
};
type Props = { pumps: PumpOption[]; assignments: Assignment[] };

const roleLabels = {
  operator: "مشغّل",
  collector: "محصّل",
  supervisor: "مشرف",
} as const;

function employeeLabel(employee: Employee): string {
  return employee.username
    ? employee.display_name + " · " + employee.username
    : employee.display_name;
}

export function PumpAssignmentManagement({ pumps, assignments }: Props) {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pumpId, setPumpId] = useState(pumps[0]?.id ?? "");
  const [role, setRole] = useState<"operator" | "collector" | "supervisor">("operator");
  const [userId, setUserId] = useState("");
  const [filterPump, setFilterPump] = useState("all");

  useEffect(() => {
    let mounted = true;
    async function loadEmployees() {
      setLoading(true);
      setLoadError(null);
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
            && typeof result.error === "string" ? result.error : "تعذر تحميل حسابات المؤسسة.";
          throw new Error(message);
        }
        const list = Array.isArray(result.users) ? result.users as Employee[] : [];
        if (mounted) setEmployees(list);
      } catch (error) {
        if (mounted) setLoadError(error instanceof Error ? error.message : "تعذر تحميل الحسابات.");
      } finally {
        if (mounted) setLoading(false);
      }
    }
    void loadEmployees();
    return () => { mounted = false; };
  }, []);

  const eligibleEmployees = useMemo(
    () => employees.filter((employee) => employee.role === role && !employee.must_change_password),
    [employees, role],
  );

  useEffect(() => {
    if (!eligibleEmployees.some((employee) => employee.id === userId)) {
      setUserId(eligibleEmployees[0]?.id ?? "");
    }
  }, [eligibleEmployees, userId]);

  const filteredAssignments = useMemo(
    () => assignments.filter((item) => filterPump === "all" || item.pump_id === filterPump),
    [assignments, filterPump],
  );

  const employeesById = useMemo(
    () => new Map(employees.map((employee) => [employee.id, employee])),
    [employees],
  );
  const pumpsById = useMemo(
    () => new Map(pumps.map((pump) => [pump.id, pump])),
    [pumps],
  );

  return (
    <div className="pump-assignment-management">
      <section className="surface-card">
        <div className="section-heading">
          <div><h2>إضافة تكليف</h2><p>اربط موظفًا بالغطاس وفق دوره المسجل في المؤسسة.</p></div>
          <span className="badge"><UserCog size={13} /> تكليف موظف</span>
        </div>
        <form action={createOrganizationPumpAssignment} className="assignment-create-form">
          <label className="field">
            <span>الغطاس</span>
            <select name="pumpId" value={pumpId} onChange={(event) => setPumpId(event.target.value)} required>
              <option value="">اختر الغطاس</option>
              {pumps.map((pump) => <option key={pump.id} value={pump.id}>{pump.name} · {pump.code}</option>)}
            </select>
          </label>
          <label className="field">
            <span>الدور</span>
            <select name="role" value={role} onChange={(event) => setRole(event.target.value as typeof role)}>
              <option value="operator">مشغّل</option>
              <option value="collector">محصّل</option>
              <option value="supervisor">مشرف</option>
            </select>
          </label>
          <label className="field">
            <span>الموظف</span>
            <select name="userId" value={userId} onChange={(event) => setUserId(event.target.value)} required disabled={loading || eligibleEmployees.length === 0}>
              <option value="">اختر الموظف</option>
              {eligibleEmployees.map((employee) => <option key={employee.id} value={employee.id}>{employeeLabel(employee)}</option>)}
            </select>
            {!loading && eligibleEmployees.length === 0
              ? <small className="field-hint">لا يوجد موظف نشط بهذا الدور. أنشئ حساب الموظف أولًا من إدارة الحسابات.</small>
              : null}
          </label>
          <button className="primary-button" type="submit" disabled={loading || !pumpId || !userId}>
            <Plus size={15} /> حفظ التكليف
          </button>
        </form>
        {loading ? <div className="inline-muted"><LoaderCircle size={14} /> جارٍ تحميل الموظفين...</div> : null}
        {loadError ? <div className="error" role="alert">{loadError}</div> : null}
      </section>

      <section className="surface-card">
        <div className="section-heading">
          <div><h2>التكليفات الحالية</h2><p>يمكن إسناد أكثر من مشغّل للغطاس نفسه. لا يمكن إزالة مشغّل ما زال مسؤولًا عن مشتركين.</p></div>
          <span className="badge"><UsersRound size={13} /> {filteredAssignments.length} تكليف</span>
        </div>
        <div className="assignment-filter">
          <label className="field">
            <span>تصفية حسب الغطاس</span>
            <select value={filterPump} onChange={(event) => setFilterPump(event.target.value)}>
              <option value="all">كل الغواطس</option>
              {pumps.map((pump) => <option key={pump.id} value={pump.id}>{pump.name}</option>)}
            </select>
          </label>
        </div>
        <div className="table-wrap">
          <table>
            <thead><tr><th>الموظف</th><th>الدور</th><th>الغطاس</th><th>الإجراء</th></tr></thead>
            <tbody>
              {filteredAssignments.map((assignment) => {
                const employee = employeesById.get(assignment.user_id);
                const pump = pumpsById.get(assignment.pump_id);
                return (
                  <tr key={assignment.id}>
                    <td>
                      <strong>{employee?.display_name ?? "موظف غير متاح"}</strong>
                      <span className="subline">{employee?.username ?? assignment.user_id.slice(0, 8)}</span>
                    </td>
                    <td>{roleLabels[assignment.assignment_role]}</td>
                    <td>{pump?.name ?? "غطاس غير متاح"}</td>
                    <td>
                      <form action={deleteOrganizationPumpAssignment}>
                        <input type="hidden" name="assignmentId" value={assignment.id} />
                        <button className="danger-button" type="submit">
                          <Trash2 size={13} /> إزالة التكليف
                        </button>
                      </form>
                    </td>
                  </tr>
                );
              })}
              {filteredAssignments.length === 0 ? (
                <tr><td colSpan={4} className="muted">لا توجد تكليفات مطابقة لهذا الاختيار.</td></tr>
              ) : null}
            </tbody>
          </table>
        </div>
        <p className="footer-note"><ShieldCheck size={13} /> تمنع قاعدة البيانات تعيين موظف من مؤسسة أخرى أو بدور لا يطابق دور حسابه، وتحمي المشتركين من فقدان مشغّلهم المسؤول.</p>
      </section>
    </div>
  );
}
