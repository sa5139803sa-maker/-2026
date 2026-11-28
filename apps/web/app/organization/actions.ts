"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireWebRole } from "@/lib/auth/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";

const allowedPumpStatuses = new Set(["active", "paused", "maintenance", "inactive"]);

function redirectWithMessage(message: string, kind: "success" | "error"): never {
  redirect(`/organization/pumps?notice=${encodeURIComponent(message)}&noticeType=${kind}`);
}

export async function createOrganizationPump(formData: FormData): Promise<void> {
  const profile = await requireWebRole("manager");
  if (!profile.organization_id) {
    redirectWithMessage("لا يوجد نطاق مؤسسة مرتبط بهذا الحساب.", "error");
  }

  const name = String(formData.get("name") ?? "").trim();
  const code = String(formData.get("code") ?? "").trim().toUpperCase();

  if (name.length < 2 || name.length > 80) {
    redirectWithMessage("اسم الغطاس يجب أن يكون بين حرفين و80 حرفًا.", "error");
  }
  if (!/^[A-Z0-9_-]{1,30}$/.test(code)) {
    redirectWithMessage("رمز الغطاس يقبل الأحرف الإنجليزية والأرقام والشرطة والشرطة السفلية فقط.", "error");
  }

  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.from("pumps").insert({
    organization_id: profile.organization_id,
    name,
    code,
    status: "active",
  });

  if (error) {
    if (error.code === "23505") {
      redirectWithMessage("رمز الغطاس مستخدم بالفعل داخل المؤسسة.", "error");
    }
    console.error("organization pump creation failed", error);
    redirectWithMessage("تعذر إضافة الغطاس. تحقق من المدخلات والصلاحيات ثم أعد المحاولة.", "error");
  }

  revalidatePath("/organization");
  revalidatePath("/organization/pumps");
  redirectWithMessage("تمت إضافة الغطاس بنجاح.", "success");
}

export async function updateOrganizationPumpStatus(formData: FormData): Promise<void> {
  const profile = await requireWebRole("manager");
  if (!profile.organization_id) {
    redirectWithMessage("لا يوجد نطاق مؤسسة مرتبط بهذا الحساب.", "error");
  }

  const pumpId = String(formData.get("pumpId") ?? "").trim();
  const status = String(formData.get("status") ?? "").trim();
  if (!/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(pumpId) || !allowedPumpStatuses.has(status)) {
    redirectWithMessage("بيانات تحديث الغطاس غير صحيحة.", "error");
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("pumps")
    .update({ status })
    .eq("id", pumpId)
    .eq("organization_id", profile.organization_id)
    .select("id")
    .maybeSingle();

  if (error) {
    console.error("organization pump status update failed", error);
    redirectWithMessage("تعذر تحديث حالة الغطاس.", "error");
  }
  if (!data) {
    redirectWithMessage("لم يتم العثور على الغطاس ضمن مؤسستك أو لا تملك صلاحية تحديثه.", "error");
  }

  revalidatePath("/organization");
  revalidatePath("/organization/pumps");
  redirectWithMessage("تم تحديث حالة الغطاس.", "success");
}
