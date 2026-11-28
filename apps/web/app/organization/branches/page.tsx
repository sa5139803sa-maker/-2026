import type { Metadata } from "next";
import { requireWebRole } from "@/lib/auth/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { BranchManagement } from "@/components/branch-management";

export const metadata: Metadata = { title: "تفرعات الغواطس" };
export const dynamic = "force-dynamic";
export const revalidate = 0;

type SearchParams = Promise<{ notice?: string; noticeType?: string }>;

export default async function OrganizationBranchesPage({
  searchParams,
}: { searchParams: SearchParams }) {
  const profile = await requireWebRole("manager");
  if (!profile.organization_id) {
    return <div className="error" role="alert">لا يوجد نطاق مؤسسة مرتبط بهذا الحساب.</div>;
  }

  const params = await searchParams;
  const notice = (params.notice ?? "").slice(0, 240);
  const noticeType = params.noticeType === "success" ? "success" : "error";

  const supabase = await createSupabaseServerClient();
  const [pumpsResult, branchesResult] = await Promise.all([
    supabase
      .from("pumps")
      .select("id,name,code")
      .eq("organization_id", profile.organization_id)
      .order("name", { ascending: true })
      .limit(100),
    supabase
      .from("branches")
      .select("id,pump_id,name,code,sort_order,is_active")
      .eq("organization_id", profile.organization_id)
      .order("pump_id", { ascending: true })
      .order("sort_order", { ascending: true })
      .limit(1000),
  ]);

  if (pumpsResult.error || branchesResult.error) {
    console.error("organization branch load failed", {
      pumps: pumpsResult.error?.message,
      branches: branchesResult.error?.message,
    });
    return (
      <>
        <header className="topbar"><div><h1>تفرعات الغواطس</h1><p>إدارة تفرعات كل غطاس.</p></div></header>
        <div className="error" role="alert">تعذر تحميل الغواطس أو التفرعات. تحقق من الاتصال وصلاحيات القراءة ثم أعد المحاولة.</div>
      </>
    );
  }

  return (
    <>
      <header className="topbar">
        <div><h1>تفرعات الغواطس</h1><p>إدارة الفروع المرتبطة بكل غطاس داخل المؤسسة.</p></div>
        <span className="badge">مدير المؤسسة</span>
      </header>
      {notice ? <div className={noticeType === "success" ? "notice notice-success" : "error"} role="status">{notice}</div> : null}
      <BranchManagement
        pumps={pumpsResult.data ?? []}
        branches={branchesResult.data ?? []}
      />
    </>
  );
}
