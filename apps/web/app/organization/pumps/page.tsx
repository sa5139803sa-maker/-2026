import type { Metadata } from "next";
import Link from "next/link";
import { Droplets, UsersRound } from "lucide-react";
import { requireWebRole } from "@/lib/auth/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const metadata: Metadata = { title: "غواطس المؤسسة" };
export const dynamic = "force-dynamic";
export const revalidate = 0;

const labels: Record<string, string> = {
  active: "نشط",
  paused: "متوقف مؤقتًا",
  maintenance: "صيانة",
  inactive: "غير نشط",
};

export default async function OrganizationPumpsPage() {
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
      <div className="organization-list-summary">
        <div><span>عدد الغواطس المعروضة</span><strong>{pumps.length}</strong></div>
        <div><span>حد العرض</span><strong>100</strong></div>
      </div>
      <section className="surface-card">
        <div className="table-wrap">
          <table>
            <thead><tr><th>الغطاس</th><th>الرمز</th><th>المشتركون النشطون</th><th>الحالة</th></tr></thead>
            <tbody>
              {pumps.map((pump) => (
                <tr key={pump.id}>
                  <td><strong>{pump.name}</strong><span className="subline" dir="ltr">{pump.id.slice(0, 8)}</span></td>
                  <td dir="ltr">{pump.code}</td>
                  <td>{subscriberCounts.get(pump.id) ?? 0}</td>
                  <td><span className={`pump-status pump-status-${pump.status}`}>{labels[pump.status] ?? "غير معروف"}</span></td>
                </tr>
              ))}
              {pumps.length === 0 ? <tr><td colSpan={4}>لا توجد غواطس مسجلة في هذه المؤسسة.</td></tr> : null}
            </tbody>
          </table>
        </div>
      </section>
      <div className="section-heading">
        <div><h2>المشتركون</h2><p>انتقل إلى قائمة المشتركين للبحث في سجلات المؤسسة.</p></div>
        <Link className="secondary-button" href="/organization/subscribers"><UsersRound size={16} /> عرض المشتركين</Link>
      </div>
    </>
  );
}
