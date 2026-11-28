import type { Metadata } from "next";
import { requireWebRole } from "@/lib/auth/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { PumpAssignmentManagement } from "@/components/pump-assignment-management";

export const metadata: Metadata = { title: "تكليفات الغواطس" };
export const dynamic = "force-dynamic";
export const revalidate = 0;

type SearchParams = Promise<{ notice?: string; noticeType?: string }>;

export default async function OrganizationAssignmentsPage({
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
  const [pumpsResult, assignmentsResult] = await Promise.all([
    supabase
      .from("pumps")
      .select("id,name,code")
      .eq("organization_id", profile.organization_id)
      .order("name", { ascending: true })
      .limit(100),
    supabase
      .from("pump_assignments")
      .select("id,pump_id,user_id,assignment_role,created_at")
      .eq("organization_id", profile.organization_id)
      .order("created_at", { ascending: true })
      .limit(2000),
  ]);

  if (pumpsResult.error || assignmentsResult.error) {
    console.error("organization pump assignment load failed", {
      pumps: pumpsResult.error?.message,
      assignments: assignmentsResult.error?.message,
    });
    return (
      <>
        <header className="topbar"><div><h1>تكليفات الغواطس</h1><p>إدارة المشغّلين والمحصّلين والمشرفين لكل غطاس.</p></div></header>
        <div className="error" role="alert">تعذر تحميل الغواطس أو التكليفات. تحقق من الاتصال وصلاحيات القراءة ثم أعد المحاولة.</div>
      </>
    );
  }

  return (
    <>
      <header className="topbar">
        <div><h1>تكليفات الغواطس</h1><p>إسناد المشغّلين والمحصّلين والمشرفين إلى الغواطس التابعة للمؤسسة.</p></div>
        <span className="badge">مدير المؤسسة</span>
      </header>
      {notice ? <div className={noticeType === "success" ? "notice notice-success" : "error"} role="status">{notice}</div> : null}
      <PumpAssignmentManagement
        pumps={pumpsResult.data ?? []}
        assignments={(assignmentsResult.data ?? []).map((item) => ({
          id: item.id,
          pump_id: item.pump_id,
          user_id: item.user_id,
          assignment_role: item.assignment_role as "operator" | "collector" | "supervisor",
          created_at: item.created_at,
        }))}
      />
    </>
  );
}
