import type { Metadata } from "next";
import Link from "next/link";
import { Activity, Droplets, UsersRound, ArrowUpLeft } from "lucide-react";
import { requireWebRole } from "@/lib/auth/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const metadata: Metadata = { title: "نظرة عامة على المؤسسة" };
export const dynamic = "force-dynamic";
export const revalidate = 0;

const pumpStatusLabels: Record<string, string> = {
  active: "يعمل",
  paused: "متوقف مؤقتًا",
  maintenance: "صيانة",
  inactive: "غير نشط",
};

export default async function OrganizationPage() {
  const profile = await requireWebRole("manager");
  const organizationId = profile.organization_id;
  if (!organizationId) {
    return <div className="error" role="alert">لا يوجد نطاق مؤسسة مرتبط بهذا الحساب.</div>;
  }

  const supabase = await createSupabaseServerClient();
  const [pumpsResult, subscribersResult, activeSubscribersResult, operationsResult] = await Promise.all([
    supabase
      .from("pumps")
      .select("id,name,code,status")
      .eq("organization_id", organizationId)
      .order("created_at", { ascending: true }),
    supabase
      .from("subscribers")
      .select("id", { count: "exact", head: true })
      .eq("organization_id", organizationId),
    supabase
      .from("subscribers")
      .select("id", { count: "exact", head: true })
      .eq("organization_id", organizationId)
      .eq("is_active", true),
    supabase
      .from("pump_operations")
      .select("id", { count: "exact", head: true })
      .eq("organization_id", organizationId)
      .in("status", ["running", "paused"]),
  ]);

  const loadError = pumpsResult.error || subscribersResult.error
    || activeSubscribersResult.error || operationsResult.error;
  const pumps = pumpsResult.data ?? [];

  return (
    <>
      <header className="topbar">
        <div>
          <h1>نظرة عامة على المؤسسة</h1>
          <p>مؤشرات مباشرة من بيانات المؤسسة وفق صلاحيات حسابك.</p>
        </div>
        <div className="topbar-actions"><span className="badge">مدير المؤسسة</span></div>
      </header>

      {loadError ? (
        <div className="error" role="alert">
          تعذر تحميل بعض مؤشرات المؤسسة. تحقق من اتصال قاعدة البيانات وصلاحيات القراءة ثم أعد تحميل الصفحة.
        </div>
      ) : null}

      <section className="grid-4 organization-stats" aria-label="مؤشرات المؤسسة">
        <div className="surface-card stat-card">
          <div><div className="stat-caption">الغواطس</div><div className="stat-value">{pumps.length}</div></div>
          <div className="stat-icon"><Droplets size={20} /></div>
        </div>
        <div className="surface-card stat-card">
          <div><div className="stat-caption">إجمالي المشتركين</div><div className="stat-value">{subscribersResult.count ?? 0}</div></div>
          <div className="stat-icon"><UsersRound size={20} /></div>
        </div>
        <div className="surface-card stat-card">
          <div><div className="stat-caption">المشتركون النشطون</div><div className="stat-value">{activeSubscribersResult.count ?? 0}</div></div>
          <div className="stat-icon"><UsersRound size={20} /></div>
        </div>
        <div className="surface-card stat-card">
          <div><div className="stat-caption">عمليات جارية أو متوقفة</div><div className="stat-value">{operationsResult.count ?? 0}</div></div>
          <div className="stat-icon"><Activity size={20} /></div>
        </div>
      </section>

      <div className="section-heading">
        <div><h2>الغواطس التابعة للمؤسسة</h2><p>تعرض هذه القائمة الغواطس التي تقع ضمن مؤسستك فقط.</p></div>
        <Link href="/organization/users" className="secondary-button">
          <UsersRound size={16} /> إدارة حسابات الموظفين
        </Link>
      </div>

      <section className="organization-pump-list" aria-label="الغواطس">
        {pumps.map((pump) => (
          <article className="surface-card organization-pump-card" key={pump.id}>
            <div className="organization-pump-mark"><Droplets size={20} /></div>
            <div className="organization-pump-main">
              <strong>{pump.name}</strong>
              <span>رمز الغطاس: <b dir="ltr">{pump.code}</b></span>
            </div>
            <span className={`pump-status pump-status-${pump.status}`}>
              {pumpStatusLabels[pump.status] ?? "حالة غير معروفة"}
            </span>
            <Link href="/organization/users" aria-label="إدارة حسابات المؤسسة">
              <ArrowUpLeft size={18} />
            </Link>
          </article>
        ))}
        {pumps.length === 0 && !loadError ? (
          <div className="surface-card empty-state">
            <Droplets size={26} />
            <strong>لا توجد غواطس مسجلة بعد</strong>
            <p>عند إضافة الغواطس إلى مؤسستك ستظهر هنا.</p>
          </div>
        ) : null}
      </section>
    </>
  );
}
