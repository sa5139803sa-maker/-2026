"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireWebRole } from "@/lib/auth/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";

const allowedPumpStatuses = new Set(["active", "paused", "maintenance", "inactive"]);

function redirectWithMessage(
  message: string,
  kind: "success" | "error",
  path = "/organization/pumps",
): never {
  redirect(`${path}?notice=${encodeURIComponent(message)}&noticeType=${kind}`);
}

function westernDigits(value: string): string {
  return value
    .replace(/[٠-٩]/g, (digit) => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)))
    .replace(/[۰-۹]/g, (digit) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)));
}

function validUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export async function createOrganizationPump(formData: FormData): Promise<void> {
  const profile = await requireWebRole("manager");
  if (!profile.organization_id) redirectWithMessage("لا يوجد نطاق مؤسسة مرتبط بهذا الحساب.", "error");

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
    if (error.code === "23505") redirectWithMessage("رمز الغطاس مستخدم بالفعل داخل المؤسسة.", "error");
    console.error("organization pump creation failed", error);
    redirectWithMessage("تعذر إضافة الغطاس. تحقق من المدخلات والصلاحيات ثم أعد المحاولة.", "error");
  }

  revalidatePath("/organization");
  revalidatePath("/organization/pumps");
  redirectWithMessage("تمت إضافة الغطاس بنجاح.", "success");
}

export async function updateOrganizationPumpStatus(formData: FormData): Promise<void> {
  const profile = await requireWebRole("manager");
  if (!profile.organization_id) redirectWithMessage("لا يوجد نطاق مؤسسة مرتبط بهذا الحساب.", "error");

  const pumpId = String(formData.get("pumpId") ?? "").trim();
  const status = String(formData.get("status") ?? "").trim();
  if (!validUuid(pumpId) || !allowedPumpStatuses.has(status)) {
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
  if (!data) redirectWithMessage("لم يتم العثور على الغطاس ضمن مؤسستك أو لا تملك صلاحية تحديثه.", "error");

  revalidatePath("/organization");
  revalidatePath("/organization/pumps");
  redirectWithMessage("تم تحديث حالة الغطاس.", "success");
}

export async function createOrganizationSubscriber(formData: FormData): Promise<void> {
  const profile = await requireWebRole("manager");
  if (!profile.organization_id) {
    redirectWithMessage("لا يوجد نطاق مؤسسة مرتبط بهذا الحساب.", "error", "/organization/subscribers");
  }

  const fullName = String(formData.get("fullName") ?? "").trim();
  const rawPhone = String(formData.get("phone") ?? "").trim();
  const phoneDigits = westernDigits(rawPhone).replace(/\D/g, "");
  const pumpId = String(formData.get("pumpId") ?? "").trim();
  const operatorId = String(formData.get("operatorId") ?? "").trim();
  const branchValue = String(formData.get("branchId") ?? "").trim();

  if (fullName.length < 2 || fullName.length > 120) {
    redirectWithMessage("اسم المشترك يجب أن يكون بين حرفين و120 حرفًا.", "error", "/organization/subscribers");
  }
  if (phoneDigits.length < 8 || phoneDigits.length > 15) {
    redirectWithMessage("أدخل رقم هاتف صحيحًا من 8 إلى 15 رقمًا.", "error", "/organization/subscribers");
  }
  if (!validUuid(pumpId) || !validUuid(operatorId) || (branchValue && !validUuid(branchValue))) {
    redirectWithMessage("اختر الغطاس والمشغّل المسؤول، وتأكد من صحة التفرع.", "error", "/organization/subscribers");
  }

  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.from("subscribers").insert({
    organization_id: profile.organization_id,
    pump_id: pumpId,
    branch_id: branchValue || null,
    operator_id: operatorId,
    full_name: fullName,
    phone: rawPhone,
    is_active: true,
  });

  if (error) {
    console.error("organization subscriber creation failed", error);
    const message = error.code === "23503"
      ? "المشغّل أو التفرع المختار لا يتبع الغطاس المحدد، أو لا يوجد تعيين صالح."
      : error.code === "23514"
        ? "تحقق من رقم الهاتف أو تعيين مسؤول المشترك."
        : "تعذر إضافة المشترك. تحقق من البيانات وصلاحيات المؤسسة ثم أعد المحاولة.";
    redirectWithMessage(message, "error", "/organization/subscribers");
  }

  revalidatePath("/organization");
  revalidatePath("/organization/subscribers");
  redirectWithMessage("تمت إضافة المشترك. سيولّد النظام رقم اشتراك فريدًا تلقائيًا.", "success", "/organization/subscribers");
}

export async function updateOrganizationSubscriber(formData: FormData): Promise<void> {
  const profile = await requireWebRole("manager");
  if (!profile.organization_id) {
    redirectWithMessage("لا يوجد نطاق مؤسسة مرتبط بهذا الحساب.", "error", "/organization/subscribers");
  }

  const subscriberId = String(formData.get("subscriberId") ?? "").trim();
  const fullName = String(formData.get("fullName") ?? "").trim();
  const rawPhone = String(formData.get("phone") ?? "").trim();
  const phoneDigits = westernDigits(rawPhone).replace(/\D/g, "");
  const branchValue = String(formData.get("branchId") ?? "").trim();

  if (!validUuid(subscriberId) || (branchValue && !validUuid(branchValue))
      || fullName.length < 2 || fullName.length > 120
      || phoneDigits.length < 8 || phoneDigits.length > 15) {
    redirectWithMessage("تحقق من اسم المشترك ورقم الهاتف والتفرع.", "error", "/organization/subscribers");
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("subscribers")
    .update({
      full_name: fullName,
      phone: rawPhone,
      branch_id: branchValue || null,
    })
    .eq("id", subscriberId)
    .eq("organization_id", profile.organization_id)
    .select("id")
    .maybeSingle();

  if (error) {
    console.error("organization subscriber update failed", error);
    redirectWithMessage(
      error.code === "23503"
        ? "التفرع المختار لا يتبع غطاس هذا المشترك."
        : "تعذر تحديث بيانات المشترك.",
      "error",
      "/organization/subscribers",
    );
  }
  if (!data) redirectWithMessage("لم يتم العثور على المشترك ضمن مؤسستك.", "error", "/organization/subscribers");

  revalidatePath("/organization/subscribers");
  redirectWithMessage("تم تحديث بيانات المشترك.", "success", "/organization/subscribers");
}

export async function archiveOrganizationSubscriber(formData: FormData): Promise<void> {
  const profile = await requireWebRole("manager");
  if (!profile.organization_id) {
    redirectWithMessage("لا يوجد نطاق مؤسسة مرتبط بهذا الحساب.", "error", "/organization/subscribers");
  }
  const subscriberId = String(formData.get("subscriberId") ?? "").trim();
  if (!validUuid(subscriberId)) {
    redirectWithMessage("معرّف المشترك غير صحيح.", "error", "/organization/subscribers");
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("subscribers")
    .update({ is_active: false })
    .eq("id", subscriberId)
    .eq("organization_id", profile.organization_id)
    .select("id")
    .maybeSingle();

  if (error) {
    console.error("organization subscriber archive failed", error);
    redirectWithMessage("تعذر أرشفة المشترك.", "error", "/organization/subscribers");
  }
  if (!data) redirectWithMessage("لم يتم العثور على المشترك ضمن مؤسستك.", "error", "/organization/subscribers");

  revalidatePath("/organization/subscribers");
  redirectWithMessage("تمت أرشفة المشترك دون حذف سجله التاريخي.", "success", "/organization/subscribers");
}

export async function reassignOrganizationSubscriberOperator(formData: FormData): Promise<void> {
  const profile = await requireWebRole("manager");
  if (!profile.organization_id) {
    redirectWithMessage("لا يوجد نطاق مؤسسة مرتبط بهذا الحساب.", "error", "/organization/subscribers");
  }

  const subscriberId = String(formData.get("subscriberId") ?? "").trim();
  const operatorId = String(formData.get("operatorId") ?? "").trim();
  const reason = String(formData.get("reason") ?? "").trim();
  if (!validUuid(subscriberId) || !validUuid(operatorId) || reason.length < 2 || reason.length > 240) {
    redirectWithMessage("اختر المشغّل الجديد وأدخل سببًا من حرفين إلى 240 حرفًا.", "error", "/organization/subscribers");
  }

  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.rpc("assign_subscriber_operator", {
    p_subscriber_id: subscriberId,
    p_operator_id: operatorId,
    p_reason: reason,
  });

  if (error) {
    console.error("subscriber operator reassignment failed", error);
    redirectWithMessage(
      error.code === "42501"
        ? "لا يمكن تنفيذ الإسناد؛ تأكد من أن المشغّل تابع للغطاس أو أن هناك تعبئة جارية."
        : "تعذر تغيير المشغّل المسؤول. تحقق من سبب الإسناد وحالة التعبئة.",
      "error",
      "/organization/subscribers",
    );
  }

  revalidatePath("/organization/subscribers");
  redirectWithMessage("تم نقل مسؤولية المشترك وتسجيل سبب التغيير في سجل التدقيق.", "success", "/organization/subscribers");
}
