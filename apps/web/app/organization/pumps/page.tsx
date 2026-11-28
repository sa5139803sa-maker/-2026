import type { Metadata } from "next";
import Link from "next/link";
import { Droplets, UsersRound } from "lucide-react";
import { requireWebRole } from "@/lib/auth/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { createOrganizationPump, updateOrganizationPumpStatus } from "@/app/organization/actions";

export const metadata: Metadata = { title: "غواطس المؤسسة" };
export const dynamic = "force-dynamic";
export const revalidate = 0;

const labels: Record<string, string> = {
  active: "نشط",
  paused: "متوقف مؤقتًا",
  maintenance: "صيانة",
  inactive: "غير نشط",
};

type SearchParams = Promise<{ notice?: string; noticeType?: string }>;

export default async function OrganizationPumpsPage({
  searchParams,
}: { searchParams: SearchParams }) {
  const params = await searchParams;
  const notice = (params.notice ?? "").slice(0, 240);
  const noticeType = params.noticeType === "success" ? "success" : "error";
  const profile = await requireWebRole("manager");
  if (!profile.organization_id) {
    return <div className="error" role="alert">لا يوجد نطاق مؤسسة مرتبط بهذا الحساب.</div>;
  }

  const supabase = await createSupabaseServerClient();
  const [pumpsResult, subscribersResult] = await Promise.all([
    supabase
      .from("pumps")
      .select("id,name,code,status,created_at")
      .eq("organization_id", profile.organization_id)
      .order("created_at", { ascending: true })
      .limit(100),
    supabase
      .from("subscribers")
      .select("pump_id")
      .eq("organization_id", profile.organization_id)
      .eq("is_active", true)
      .limit(2000),
  ]);

  if (pumpsResult.error || subscribersResult.error) {
    return (
      <>
        <header className="topbar"><div><h1>غواطس المؤسسة</h1><p>قائمة الغواطس المسجلة في مؤسستك.</p></div></header>
        <div className="error" role="alert">تعذر تحميل قائمة الغواطس. تحقق من الاتصال والصلاحيات ثم أعد المحاولة.</div>
      </>
    );
  }

  const subscriberCounts = new Map<string, number>();
  for (const subscriber of subscribersResult.data ?? []) {
    if (!subscriber.pump_id) continue;
    subscriberCounts.set(subscriber.pump_id, (subscriberCounts.get(subscriber.pump_id) ?? 0) + 1);
  }

  const pumps = pumpsResult.data ?? [];
  return (
    <>
      <header className="topbar">
        <div><h1>غواطس المؤسسة</h1><p>عرض بيانات الغواطس وعدد المشتركين النشطين المرتبطين بكل غطاس.</p></div>
        <span className="badge">عرض بيانات المؤسسة</span>
      </header>
      {notice ? <div className={noticeType === "success" ? "notice notice-success" : "error"} role="status">{notice}</div> : null}
      <section className="surface-card pump-create-card">
        <div className="section-heading">
          <div><h2>إضافة غطاس</h2><p>يُنشأ الغطاس داخل مؤسستك فقط، ويكون نشطًا عند الإضافة.</p></div>
        </div>
        <form action={createOrganizationPump} className="form-grid pump-create-form">
          <label className="field">
            <span>اسم الغطاس</span>
            <input name="name" required minLength={2} maxLength={80} placeholder="مثال: الغطاس الرئيسي" />
          </label>
          <label className="field">
            <span>رمز الغطاس</span>
            <input name="code" required maxLength={30} pattern="[A-Za-z0-9_-]{1,30}" dir="ltr" placeholder="PUMP-01" />
          </label>
          <div className="wide form-submit-row">
            <button className="primary-button" type="submit"><Droplets size={16} /> إضافة الغطاس</button>
          </div>
        </form>
      </section>
      <div className="organization-list-summary">
        <div><span>عدد الغواطس المعروضة</span><strong>{pumps.length}</strong></div>
        <div><span>حد العرض</span><strong>100</strong></div>
      </div>
      <section className="surface-card">
        <div className="table-wrap">
          <table>
            <thead><tr><th>الغطاس</th><th>الرمز</th><th>المشتركون النشطون</th><th>الحالة</th><th>تحديث الحالة</th></tr></thead>
            <tbody>
              {pumps.map((pump) => (
                <tr key={pump.id}>
                  <td><strong>{pump.name}</strong><span className="subline" dir="ltr">{pump.id.slice(0, 8)}</span></td>
                  <td dir="ltr">{pump.code}</td>
                  <td>{subscriberCounts.get(pump.id) ?? 0}</td>
                  <td><span className={`pump-status pump-status-${pump.status}`}>{labels[pump.status] ?? "غير معروف"}</span></td>
                  <td>
                    <form action={updateOrganizationPumpStatus} className="pump-status-form">
                      <input type="hidden" name="pumpId" value={pump.id} />
                      <select name="status" defaultValue={pump.status} aria-label={`حالة ${pump.name}`}>
                        <option value="active">نشط</option>
                        <option value="paused">متوقف مؤقتًا</option>
                        <option value="maintenance">صيانة</option>
                        <option value="inactive">غير نشط</option>
                      </select>
                      <button className="secondary-button" type="submit">حفظ</button>
                    </form>
                  </td>
                </tr>
              ))}
              {pumps.length === 0 ? <tr><td colSpan={5}>لا توجد غواطس مسجلة في هذه المؤسسة.</td></tr> : null}
            </tbody>
          </table>
        </div>
      </section>
      <p className="footer-note">لا يتوفر حذف مباشر للغطاس حفاظًا على سجلات التشغيل التاريخية. استخدم تغيير الحالة إلى «غير نشط» لإيقاف استخدامه مستقبلًا.</p>
      <div className="section-heading">
        <div><h2>المشتركون</h2><p>انتقل إلى قائمة المشتركين للبحث في سجلات المؤسسة.</p></div>
        <Link className="secondary-button" href="/organization/subscribers"><UsersRound size={16} /> عرض المشتركين</Link>
      </div>
    </>
  );
}
