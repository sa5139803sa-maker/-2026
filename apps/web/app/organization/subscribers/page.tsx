import type { Metadata } from "next";
import Link from "next/link";
import { Search, UsersRound } from "lucide-react";
import { requireWebRole } from "@/lib/auth/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const metadata: Metadata = { title: "مشتركو المؤسسة" };
export const dynamic = "force-dynamic";
export const revalidate = 0;

type SearchParams = Promise<{ q?: string; pump?: string; status?: string }>;

function maskPhone(phone: string | null): string {
  if (!phone) return "غير مسجل";
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 4) return "••••";
  return "•••• " + digits.slice(-4);
}

export default async function OrganizationSubscribersPage({
  searchParams,
}: { searchParams: SearchParams }) {
  const profile = await requireWebRole("manager");
  if (!profile.organization_id) {
    return <div className="error" role="alert">لا يوجد نطاق مؤسسة مرتبط بهذا الحساب.</div>;
  }

  const params = await searchParams;
  const query = (params.q ?? "").trim().slice(0, 80);
  const pumpId = (params.pump ?? "").trim();
  const status = params.status === "inactive" ? "inactive" : params.status === "active" ? "active" : "all";

  const supabase = await createSupabaseServerClient();
  const [subscribersResult, pumpsResult, branchesResult] = await Promise.all([
    (() => {
      let builder = supabase
        .from("subscribers")
        .select("id,subscriber_number,full_name,phone,pump_id,branch_id,is_active,weekly_quota_minutes,default_weekday")
        .eq("organization_id", profile.organization_id)
        .order("subscriber_number", { ascending: true })
        .limit(500);
      if (pumpId) builder = builder.eq("pump_id", pumpId);
      if (status === "active") builder = builder.eq("is_active", true);
      if (status === "inactive") builder = builder.eq("is_active", false);
      if (query) {
        const escaped = query.replace(/[,%()]/g, "");
        if (escaped) builder = builder.or(`full_name.ilike.%${escaped}%,subscriber_number.eq.${/^\d{6}$/.test(escaped) ? escaped : "0"}`);
      }
      return builder;
    })(),
    supabase
      .from("pumps")
      .select("id,name,code")
      .eq("organization_id", profile.organization_id)
      .order("name", { ascending: true }),
    supabase
      .from("branches")
      .select("id,name,pump_id")
      .eq("organization_id", profile.organization_id)
      .order("sort_order", { ascending: true }),
  ]);

  if (subscribersResult.error || pumpsResult.error || branchesResult.error) {
    return (
      <>
        <header className="topbar"><div><h1>مشتركو المؤسسة</h1><p>قائمة المشتركين المسجلين ضمن مؤسستك.</p></div></header>
        <div className="error" role="alert">تعذر تحميل قائمة المشتركين. تحقق من الاتصال والصلاحيات ثم أعد المحاولة.</div>
      </>
    );
  }

  const pumpNames = new Map((pumpsResult.data ?? []).map((pump) => [pump.id, pump.name + (pump.code ? " · " + pump.code : "")]));
  const branchNames = new Map((branchesResult.data ?? []).map((branch) => [branch.id, branch.name]));
  const subscribers = subscribersResult.data ?? [];

  return (
    <>
      <header className="topbar">
        <div><h1>مشتركو المؤسسة</h1><p>بحث وعرض آمن لبيانات المشتركين ضمن مؤسستك.</p></div>
        <span className="badge">بيانات محدودة</span>
      </header>
      <section className="surface-card subscriber-filter-card">
        <form method="GET" className="subscriber-filter-form">
          <label className="field">
            <span>اسم المشترك أو رقمه</span>
            <input name="q" defaultValue={query} placeholder="ابحث بالاسم أو رقم الاشتراك" maxLength={80} />
          </label>
          <label className="field">
            <span>الغطاس</span>
            <select name="pump" defaultValue={pumpId}>
              <option value="">كل الغواطس</option>
              {(pumpsResult.data ?? []).map((pump) => <option key={pump.id} value={pump.id}>{pump.name}</option>)}
            </select>
          </label>
          <label className="field">
            <span>حالة الاشتراك</span>
            <select name="status" defaultValue={status}>
              <option value="all">الكل</option>
              <option value="active">نشط</option>
              <option value="inactive">مؤرشف / غير نشط</option>
            </select>
          </label>
          <button className="primary-button" type="submit"><Search size={16} /> بحث</button>
        </form>
      </section>
      <div className="organization-list-summary">
        <div><span>النتائج المطابقة</span><strong>{subscribers.length}</strong></div>
        <div><span>حد النتائج</span><strong>500</strong></div>
      </div>
      <section className="surface-card">
        <div className="table-wrap">
          <table>
            <thead><tr><th>المشترك</th><th>الهاتف</th><th>الغطاس</th><th>التفرع</th><th>الحصة الأسبوعية</th><th>الحالة</th></tr></thead>
            <tbody>
              {subscribers.map((subscriber) => (
                <tr key={subscriber.id}>
                  <td><strong>{subscriber.full_name}</strong><span className="subline">رقم الاشتراك: <b dir="ltr">{subscriber.subscriber_number ?? "—"}</b></span></td>
                  <td dir="ltr">{maskPhone(subscriber.phone)}</td>
                  <td>{subscriber.pump_id ? pumpNames.get(subscriber.pump_id) ?? "غير محدد" : "غير محدد"}</td>
                  <td>{subscriber.branch_id ? branchNames.get(subscriber.branch_id) ?? "—" : "—"}</td>
                  <td>{subscriber.weekly_quota_minutes ? `${subscriber.weekly_quota_minutes} دقيقة` : "غير محددة"}</td>
                  <td><span className={`pump-status ${subscriber.is_active ? "pump-status-active" : ""}`}>{subscriber.is_active ? "نشط" : "غير نشط"}</span></td>
                </tr>
              ))}
              {subscribers.length === 0 ? <tr><td colSpan={6}>لا توجد نتائج مطابقة للبحث.</td></tr> : null}
            </tbody>
          </table>
        </div>
      </section>
      <div className="section-heading">
        <div><h2>إدارة المشتركين</h2><p>هذه الصفحة للبحث والعرض؛ عمليات الإضافة والتعديل والاستيراد ستُربط بعد اعتماد نموذج الإدارة الكامل.</p></div>
        <Link className="secondary-button" href="/organization"><UsersRound size={16} /> العودة للوحة المؤسسة</Link>
      </div>
    </>
  );
}
