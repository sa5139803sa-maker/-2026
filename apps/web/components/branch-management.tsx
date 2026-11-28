"use client";

import { useMemo, useState } from "react";
import { GitBranch, Plus, Save } from "lucide-react";
import { createOrganizationBranch, updateOrganizationBranch } from "@/app/organization/actions";

type PumpOption = { id: string; name: string; code: string };
type Branch = {
  id: string;
  pump_id: string;
  name: string;
  code: string | null;
  sort_order: number;
  is_active: boolean;
};

type Props = { pumps: PumpOption[]; branches: Branch[] };

export function BranchManagement({ pumps, branches }: Props) {
  const [pumpId, setPumpId] = useState(pumps[0]?.id ?? "");
  const [filterPump, setFilterPump] = useState("all");
  const visibleBranches = useMemo(
    () => branches.filter((branch) => filterPump === "all" || branch.pump_id === filterPump),
    [branches, filterPump],
  );
  const pumpNames = useMemo(
    () => new Map(pumps.map((pump) => [pump.id, pump.name])),
    [pumps],
  );

  return (
    <div className="branch-management">
      <section className="surface-card">
        <div className="section-heading">
          <div><h2>إضافة تفرّع جديد</h2><p>يرتبط كل تفرّع بغطاس واحد داخل المؤسسة.</p></div>
          <span className="badge"><GitBranch size={13} /> تفرّع</span>
        </div>
        <form action={createOrganizationBranch} className="branch-create-form">
          <label className="field">
            <span>الغطاس</span>
            <select name="pumpId" value={pumpId} onChange={(event) => setPumpId(event.target.value)} required>
              <option value="">اختر الغطاس</option>
              {pumps.map((pump) => <option key={pump.id} value={pump.id}>{pump.name} · {pump.code}</option>)}
            </select>
          </label>
          <label className="field">
            <span>اسم التفرّع</span>
            <input name="name" minLength={2} maxLength={80} required placeholder="مثال: الفرع الشرقي" />
          </label>
          <label className="field">
            <span>رمز التفرّع (اختياري)</span>
            <input name="code" maxLength={30} dir="ltr" placeholder="BR-01" />
          </label>
          <label className="field">
            <span>الترتيب</span>
            <input name="sortOrder" type="number" min={0} max={10000} step={1} defaultValue={0} />
          </label>
          <button className="primary-button" type="submit" disabled={!pumpId}><Plus size={15} /> إضافة التفرّع</button>
        </form>
      </section>

      <section className="surface-card">
        <div className="section-heading">
          <div><h2>التفرعات المسجلة</h2><p>يمكن تعديل الاسم والرمز والترتيب أو أرشفة التفرّع دون حذف السجلات.</p></div>
          <span className="badge"><GitBranch size={13} /> {visibleBranches.length} تفرّع</span>
        </div>
        <div className="branch-filter">
          <label className="field">
            <span>الغطاس</span>
            <select value={filterPump} onChange={(event) => setFilterPump(event.target.value)}>
              <option value="all">كل الغواطس</option>
              {pumps.map((pump) => <option key={pump.id} value={pump.id}>{pump.name}</option>)}
            </select>
          </label>
        </div>
        <div className="branch-cards">
          {visibleBranches.map((branch) => (
            <article className="branch-card" key={branch.id}>
              <div className="branch-card-heading">
                <div className="branch-icon"><GitBranch size={18} /></div>
                <div className="branch-heading-copy">
                  <strong>{branch.name}</strong>
                  <span>{pumpNames.get(branch.pump_id) ?? "غطاس غير متاح"}</span>
                </div>
                <span className={`pump-status ${branch.is_active ? "pump-status-active" : ""}`}>
                  {branch.is_active ? "نشط" : "مؤرشف"}
                </span>
              </div>
              <form action={updateOrganizationBranch} className="branch-edit-form">
                <input type="hidden" name="branchId" value={branch.id} />
                <label className="field">
                  <span>الاسم</span>
                  <input name="name" defaultValue={branch.name} required minLength={2} maxLength={80} />
                </label>
                <label className="field">
                  <span>الرمز</span>
                  <input name="code" defaultValue={branch.code ?? ""} maxLength={30} dir="ltr" />
                </label>
                <label className="field">
                  <span>الترتيب</span>
                  <input name="sortOrder" type="number" min={0} max={10000} step={1} defaultValue={branch.sort_order} />
                </label>
                <label className="branch-active-toggle">
                  <input type="checkbox" name="isActive" defaultChecked={branch.is_active} />
                  <span>تفرّع نشط</span>
                </label>
                <button className="secondary-button" type="submit"><Save size={14} /> حفظ</button>
              </form>
            </article>
          ))}
          {visibleBranches.length === 0 ? (
            <div className="empty-state">
              <GitBranch size={24} />
              <strong>لا توجد تفرعات</strong>
              <p>أضف تفرّعًا جديدًا أو غيّر الغطاس المحدد.</p>
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}
