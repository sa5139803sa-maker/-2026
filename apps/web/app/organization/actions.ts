"use server";

import { revalidatePath } from "next/cache";
import { requireWebRole } from "@/lib/auth/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";

const allowedPumpStatuses = new Set(["active", "paused", "maintenance", "inactive"]);

export async function createOrganizationPump(formData: FormData) {
  const profile = await requireWebRole("manager");
  if (!profile.organization_id) {
    return { ok: false, message: "لا يوجد نطاق مؤسسة مرتبط بهذا الحساب." };
  }

  const name = String(formData.get("name") ?? "").trim();
  const code = String(formData.get("code") ?? "").trim().toUpperCase();

  if (name.length < 2 || name.length > 80) {
    return { ok: false, message: "اسم الغطاس يجب أن يكون بين حرفين و80 حرفًا." };
  }
  if (!/^[A-Z0-9_-]{1,30}$/.test(code)) {
    return { ok: false, message: "رمز الغطاس يقبل الأحرف الإنجليزية والأرقام والشرطة والشرطة السفلية فقط." };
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
      return { ok: false, message: "رمز الغطاس مستخدم بالفعل داخل المؤسسة." };
    }
    console.error("organization pump creation failed", error);
    return { ok: false, message: "تعذر إضافة الغطاس. تحقق من المدخلات والصلاحيات ثم أعد المحاولة." };
  }

  revalidatePath("/organization");
  revalidatePath("/organization/pumps");
  return { ok: true, message: "تمت إضافة الغطاس بنجاح." };
}

export async function updateOrganizationPumpStatus(formData: FormData) {
  const profile = await requireWebRole("manager");
  if (!profile.organization_id) {
    return { ok: false, message: "لا يوجد نطاق مؤسسة مرتبط بهذا الحساب." };
  }

  const pumpId = String(formData.get("pumpId") ?? "").trim();
  const status = String(formData.get("status") ?? "").trim();
  if (!/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(pumpId) || !allowedPumpStatuses.has(status)) {
    return { ok: false, message: "بيانات تحديث الغطاس غير صحيحة." };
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
    return { ok: false, message: "تعذر تحديث حالة الغطاس." };
  }
  if (!data) {
    return { ok: false, message: "لم يتم العثور على الغطاس ضمن مؤسستك أو لا تملك صلاحية تحديثه." };
  }

  revalidatePath("/organization");
  revalidatePath("/organization/pumps");
  return { ok: true, message: "تم تحديث حالة الغطاس." };
}
