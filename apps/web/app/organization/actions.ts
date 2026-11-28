"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireWebRole } from "@/lib/auth/server";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { isValidSubscriberPhone, isValidUuid } from "@/lib/subscriber-management-rules";

const allowedPumpStatuses = new Set(["active", "paused", "maintenance", "inactive"]);

function redirectWithMessage(
  message: string,
  kind: "success" | "error",
  path = "/organization/pumps",
): never {
  redirect(`${path}?notice=${encodeURIComponent(message)}&noticeType=${kind}`);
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
  if (!isValidUuid(pumpId) || !allowedPumpStatuses.has(status)) {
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

export async function createOrganizationBranch(formData: FormData): Promise<void> {
  const profile = await requireWebRole("manager");
  if (!profile.organization_id) {
    redirectWithMessage("لا يوجد نطاق مؤسسة مرتبط بهذا الحساب.", "error", "/organization/branches");
  }

  const pumpId = String(formData.get("pumpId") ?? "").trim();
  const name = String(formData.get("name") ?? "").trim();
  const rawCode = String(formData.get("code") ?? "").trim().toUpperCase();
  const sortOrder = Number(formData.get("sortOrder") ?? 0);

  if (!isValidUuid(pumpId) || name.length < 2 || name.length > 80
      || (rawCode && !/^[A-Z0-9_-]{1,30}$/.test(rawCode))
      || !Number.isSafeInteger(sortOrder) || sortOrder < 0 || sortOrder > 10000) {
    redirectWithMessage("تحقق من الغطاس واسم التفرّع والرمز والترتيب.", "error", "/organization/branches");
  }

  const supabase = await createSupabaseServerClient();
  const { data: pump, error: pumpError } = await supabase
    .from("pumps")
    .select("id")
    .eq("id", pumpId)
    .eq("organization_id", profile.organization_id)
    .maybeSingle();
  if (pumpError || !pump) {
    redirectWithMessage("الغطاس المختار لا يتبع مؤسستك.", "error", "/organization/branches");
  }

  const { error } = await supabase.from("branches").insert({
    pump_id: pumpId,
    name,
    code: rawCode || null,
    sort_order: sortOrder,
    is_active: true,
  });
  if (error) {
    console.error("organization branch creation failed", error);
    redirectWithMessage(
      error.code === "23505"
        ? "اسم التفرّع أو رمزه مستخدم بالفعل لهذا الغطاس."
        : "تعذر إنشاء التفرّع. تحقق من البيانات والصلاحيات.",
      "error",
      "/organization/branches",
    );
  }

  revalidatePath("/organization/branches");
  revalidatePath("/organization/subscribers");
  redirectWithMessage("تم إنشاء التفرّع.", "success", "/organization/branches");
}

export async function updateOrganizationBranch(formData: FormData): Promise<void> {
  const profile = await requireWebRole("manager");
  if (!profile.organization_id) {
    redirectWithMessage("لا يوجد نطاق مؤسسة مرتبط بهذا الحساب.", "error", "/organization/branches");
  }

  const branchId = String(formData.get("branchId") ?? "").trim();
  const name = String(formData.get("name") ?? "").trim();
  const rawCode = String(formData.get("code") ?? "").trim().toUpperCase();
  const sortOrder = Number(formData.get("sortOrder") ?? 0);
  const isActive = formData.get("isActive") === "on";

  if (!isValidUuid(branchId) || name.length < 2 || name.length > 80
      || (rawCode && !/^[A-Z0-9_-]{1,30}$/.test(rawCode))
      || !Number.isSafeInteger(sortOrder) || sortOrder < 0 || sortOrder > 10000) {
    redirectWithMessage("تحقق من اسم التفرّع ورمزه وترتيبه.", "error", "/organization/branches");
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("branches")
    .update({
      name,
      code: rawCode || null,
      sort_order: sortOrder,
      is_active: isActive,
    })
    .eq("id", branchId)
    .eq("organization_id", profile.organization_id)
    .select("id")
    .maybeSingle();

  if (error) {
    console.error("organization branch update failed", error);
    redirectWithMessage(
      error.code === "23505"
        ? "اسم التفرّع أو رمزه مستخدم بالفعل لهذا الغطاس."
        : "تعذر تحديث التفرّع.",
      "error",
      "/organization/branches",
    );
  }
  if (!data) {
    redirectWithMessage("لم يتم العثور على التفرّع ضمن مؤسستك.", "error", "/organization/branches");
  }

  revalidatePath("/organization/branches");
  revalidatePath("/organization/subscribers");
  redirectWithMessage("تم تحديث التفرّع.", "success", "/organization/branches");
}

export async function createOrganizationPumpAssignment(formData: FormData): Promise<void> {
  const profile = await requireWebRole("manager");
  if (!profile.organization_id) {
    redirectWithMessage("لا يوجد نطاق مؤسسة مرتبط بهذا الحساب.", "error", "/organization/assignments");
  }

  const pumpId = String(formData.get("pumpId") ?? "").trim();
  const userId = String(formData.get("userId") ?? "").trim();
  const role = String(formData.get("role") ?? "").trim();

  if (!isValidUuid(pumpId) || !isValidUuid(userId)
      || !["operator", "collector", "supervisor"].includes(role)) {
    redirectWithMessage("اختر غطاسًا وموظفًا ودورًا صالحًا.", "error", "/organization/assignments");
  }

  const supabase = await createSupabaseServerClient();
  const [pumpResult, employeeResult] = await Promise.all([
    supabase
      .from("pumps")
      .select("id")
      .eq("id", pumpId)
      .eq("organization_id", profile.organization_id)
      .maybeSingle(),
    supabase
      .from("profiles")
      .select("id,role")
      .eq("id", userId)
      .eq("organization_id", profile.organization_id)
      .eq("role", role)
      .maybeSingle(),
  ]);

  if (pumpResult.error || !pumpResult.data) {
    redirectWithMessage("الغطاس غير موجود ضمن مؤسستك.", "error", "/organization/assignments");
  }
  if (employeeResult.error || !employeeResult.data) {
    redirectWithMessage("الموظف المختار لا يملك الدور المطلوب أو لا يتبع مؤسستك.", "error", "/organization/assignments");
  }

  const { error } = await supabase.from("pump_assignments").insert({
    organization_id: profile.organization_id,
    pump_id: pumpId,
    user_id: userId,
    assignment_role: role,
  });

  if (error) {
    console.error("pump assignment creation failed", error);
    redirectWithMessage(
      error.code === "23505"
        ? "هذا الموظف معيّن بالفعل لهذا الغطاس بهذا الدور."
        : "تعذر حفظ التكليف. تحقق من صلاحيات المؤسسة والتعيين.",
      "error",
      "/organization/assignments",
    );
  }

  revalidatePath("/organization/assignments");
  revalidatePath("/organization/subscribers");
  redirectWithMessage("تم تعيين الموظف للغطاس.", "success", "/organization/assignments");
}

export async function deleteOrganizationPumpAssignment(formData: FormData): Promise<void> {
  const profile = await requireWebRole("manager");
  if (!profile.organization_id) {
    redirectWithMessage("لا يوجد نطاق مؤسسة مرتبط بهذا الحساب.", "error", "/organization/assignments");
  }

  const assignmentId = String(formData.get("assignmentId") ?? "").trim();
  if (!isValidUuid(assignmentId)) {
    redirectWithMessage("معرّف التكليف غير صحيح.", "error", "/organization/assignments");
  }

  const supabase = await createSupabaseServerClient();
  const { error, count } = await supabase
    .from("pump_assignments")
    .delete({ count: "exact" })
    .eq("id", assignmentId)
    .eq("organization_id", profile.organization_id);

  if (error) {
    console.error("pump assignment deletion failed", error);
    redirectWithMessage(
      error.code === "23503"
        ? "لا يمكن إزالة هذا التكليف قبل نقل المشتركين المسندين إلى هذا المشغّل."
        : "تعذر إزالة التكليف.",
      "error",
      "/organization/assignments",
    );
  }
  if (!count) {
    redirectWithMessage("لم يتم العثور على التكليف ضمن مؤسستك.", "error", "/organization/assignments");
  }

  revalidatePath("/organization/assignments");
  revalidatePath("/organization/subscribers");
  redirectWithMessage("تمت إزالة التكليف.", "success", "/organization/assignments");
}

export async function createOrganizationSubscriber(formData: FormData): Promise<void> {
  const profile = await requireWebRole("manager");
  if (!profile.organization_id) {
    redirectWithMessage("لا يوجد نطاق مؤسسة مرتبط بهذا الحساب.", "error", "/organization/subscribers");
  }

  const fullName = String(formData.get("fullName") ?? "").trim();
  const rawPhone = String(formData.get("phone") ?? "").trim();
  const pumpId = String(formData.get("pumpId") ?? "").trim();
  const operatorId = String(formData.get("operatorId") ?? "").trim();
  const branchValue = String(formData.get("branchId") ?? "").trim();

  if (fullName.length < 2 || fullName.length > 120) {
    redirectWithMessage("اسم المشترك يجب أن يكون بين حرفين و120 حرفًا.", "error", "/organization/subscribers");
  }
  if (!isValidSubscriberPhone(rawPhone)) {
    redirectWithMessage("أدخل رقم هاتف صحيحًا من 8 إلى 15 رقمًا.", "error", "/organization/subscribers");
  }
  if (!isValidUuid(pumpId) || !isValidUuid(operatorId) || (branchValue && !isValidUuid(branchValue))) {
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
  const branchValue = String(formData.get("branchId") ?? "").trim();

  if (!isValidUuid(subscriberId) || (branchValue && !isValidUuid(branchValue))
      || fullName.length < 2 || fullName.length > 120
      || !isValidSubscriberPhone(rawPhone)) {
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
  if (!isValidUuid(subscriberId)) {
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
  if (!isValidUuid(subscriberId) || !isValidUuid(operatorId) || reason.length < 2 || reason.length > 240) {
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
