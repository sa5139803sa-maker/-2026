/** Convert Arabic-Indic and Persian phone digits to Western digits. */
export function normalizeSubscriberPhoneDigits(value: string): string {
  const westernized = value
    .replace(/[٠-٩]/g, (digit) => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)))
    .replace(/[۰-۹]/g, (digit) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)));
  return westernized.replace(/\D/g, "");
}

export function isValidSubscriberPhone(value: string): boolean {
  const digits = normalizeSubscriberPhoneDigits(value);
  return digits.length >= 8 && digits.length <= 15;
}

/** Accept canonical UUID values only; caller still scopes all DB queries by tenant. */
export function isValidUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
