import type { Metadata } from "next";
import { requireWebRole } from "@/lib/auth/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { SubscriberManagement } from "@/components/subscriber-management";

export const metadata: Metadata = { title: "مشتركو المؤسسة" };
export const dynamic = "force-dynamic";
export const revalidate = 0;

type SearchParams = Promise<{
  q?: string;
  pump?: string;
  status?: string;
  notice?: string;
  noticeType?: string;
}>;

export default async function OrganizationSubscribersPage({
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
  const [subscribersResult, pumpsResult, branchesResult, assignmentsResult] = await Promise.all([
    supabase
      .from("subscribers")
      .select("id,subscriber_number,full_name,phone,pump_id,branch_id,operator_id,is_active")
      .eq("organization_id", profile.organization_id)
      .order("subscriber_number", { ascending: true })
      .limit(500),
    supabase
      .from("pumps")
      .select("id,name,code")
      .eq("organization_id", profile.organization_id)
      .order("name", { ascending: true })
      .limit(100),
    supabase
      .from("branches")
      .select("id,name,pump_id,sort_order,is_active")
      .eq("organization_id", profile.organization_id)
      .eq("is_active", true)
      .order("sort_order", { ascending: true })
      .limit(500),
    supabase
      .from("pump_assignments")
      .select("user_id,pump_id,assignment_role")
      .eq("organization_id", profile.organization_id)
      .eq("assignment_role", "operator")
      .limit(2000),
  ]);

  if (subscribersResult.error || pumpsResult.error || branchesResult.error || assignmentsResult.error) {
    console.error("organization subscriber directory load failed", {
      subscribers: subscribersResult.error?.message,
      pumps: pumpsResult.error?.message,
      branches: branchesResult.error?.message,
      assignments: assignmentsResult.error?.message,
    });
    return (
      <>
        <header className="topbar">
          <div><h1>مشتركو المؤسسة</h1><p>إدارة سجلات المشتركين والمسؤوليات.</p></div>
        </header>
        <div className="error" role="alert">تعذر تحميل بيانات المشتركين أو التعيينات. تحقق من اتصال قاعدة البيانات وصلاحيات القراءة ثم أعد المحاولة.</div>
      </>
    );
  }

  const subscribers = (subscribersResult.data ?? []).map((subscriber) => ({
    ...subscriber,
    phone: subscriber.phone ?? "",
  }));
  const pumps = pumpsResult.data ?? [];
  const branches = branchesResult.data ?? [];
  const assignments = (assignmentsResult.data ?? []).map((assignment) => ({
    user_id: assignment.user_id,
    pump_id: assignment.pump_id,
  }));

  return (
    <>
      <header className="topbar">
        <div>
          <h1>مشتركو المؤسسة</h1>
          <p>إدارة بيانات المشتركين وتعيين المشغّل المسؤول لكل مشترك.</p>
        </div>
        <span className="badge">مدير المؤسسة</span>
      </header>
      {notice ? (
        <div className={noticeType === "success" ? "notice notice-success" : "error"} role="status">
          {notice}
        </div>
      ) : null}
      <SubscriberManagement
        subscribers={subscribers}
        pumps={pumps}
        branches={branches}
        assignments={assignments}
      />
    </>
  );
}
