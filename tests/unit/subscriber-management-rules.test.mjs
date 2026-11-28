import assert from "node:assert/strict";
import test from "node:test";
import {
  isValidSubscriberPhone,
  isValidUuid,
  normalizeSubscriberPhoneDigits,
} from "../../apps/web/lib/subscriber-management-rules.ts";

test("normalizes Arabic-Indic and Persian digits in Palestinian phone entries", () => {
  assert.equal(normalizeSubscriberPhoneDigits("٠٥٩-١٢٣-٤٥٦٧"), "0591234567");
  assert.equal(normalizeSubscriberPhoneDigits("۰۵۹ ۱۲۳ ۴۵۶۷"), "0591234567");
  assert.equal(normalizeSubscriberPhoneDigits("+970 (59) 123-4567"), "970591234567");
});

test("accepts phone numbers from 8 to 15 digits and rejects invalid lengths", () => {
  assert.equal(isValidSubscriberPhone("0591234567"), true);
  assert.equal(isValidSubscriberPhone("٠٥٩١٢٣٤٥٦٧"), true);
  assert.equal(isValidSubscriberPhone("+970 59 123 4567"), true);
  assert.equal(isValidSubscriberPhone("1234567"), false);
  assert.equal(isValidSubscriberPhone("1234567890123456"), false);
  assert.equal(isValidSubscriberPhone("no phone"), false);
});

test("validates canonical UUID values", () => {
  assert.equal(isValidUuid("550e8400-e29b-41d4-a716-446655440000"), true);
  assert.equal(isValidUuid("not-a-uuid"), false);
  assert.equal(isValidUuid("550e8400-e29b-41d4-a716-44665544000z"), false);
});
