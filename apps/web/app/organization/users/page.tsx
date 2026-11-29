import type { Metadata } from "next";
import { AccountConsole } from "@/components/account-console";
import { requireWebRole } from "@/lib/auth/server";

export const metadata: Metadata = { title: "حسابات موظفي المؤسسة" };
export const dynamic = "force-dynamic";
export const revalidate = 0;

export default async function OrganizationUsersPage() {
  const profile = await requireWebRole("manager");

  return (
    <>
      <header className="topbar">
        <div>
          <h1>حسابات موظفي المؤسسة</h1>
          <p>إنشاء حسابات الموظفين وإدارة كلمات المرور المؤقتة ضمن مؤسستك.</p>
        </div>
        <div className="topbar-actions"><span className="badge">مدير المؤسسة</span></div>
      </header>
      <AccountConsole mode="organization" organizationId={profile.organization_id ?? undefined} />
    </>
  );
}
