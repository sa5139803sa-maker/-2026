import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const migration = readFileSync(
  new URL("../../supabase/migrations/20261129080000_create_guarded_schedule_exceptions.sql", import.meta.url),
  "utf8",
);

// These are static migration contract checks. They complement (but do not
// replace) applying the migration and exercising the RPCs against PostgreSQL.
test("weekly balance accounts for skipped quota and expires only the true remainder", () => {
  assert.match(migration, /forfeited_minutes integer NOT NULL DEFAULT 0/);
  assert.match(
    migration,
    /quota_minutes\s*-\s*consumed_minutes\s*-\s*expired_minutes\s*-\s*forfeited_minutes/,
  );
  assert.match(
    migration,
    /v_expired_minutes :=\s*v_cycle\.quota_minutes\s*-\s*v_cycle\.consumed_minutes\s*-\s*v_cycle\.forfeited_minutes/,
  );
  assert.match(migration, /scheduled_item_skipped/);
});

test("exceptions are append-only and have no direct client write grant", () => {
  assert.match(migration, /CREATE TABLE public\.schedule_exceptions/);
  assert.match(migration, /ALTER TABLE public\.schedule_exceptions ENABLE ROW LEVEL SECURITY/);
  assert.match(
    migration,
    /REVOKE ALL ON public\.schedule_exceptions FROM PUBLIC, anon, authenticated, service_role/,
  );
  assert.match(migration, /CREATE POLICY schedule_exceptions_manager_select/);
  assert.match(migration, /schedule_exceptions_append_only/);
  assert.match(migration, /Only the organization manager can create schedule exceptions/);
});

test("moves and duration increases reuse the guarded weekly entitlement transfer", () => {
  assert.match(migration, /transfer_weekly_entitlement_minutes_internal\(/);
  assert.match(migration, /The requested duration exceeds the subscriber/);
  assert.match(migration, /A moved weekly allocation must remain inside the same effective weekly cycle/);
  assert.match(migration, /The subscriber already has a recurring entry on the target date/);
});

test("queue materialization applies adjustments after entitlement attachment and adds extra sessions", () => {
  assert.match(migration, /CREATE TRIGGER z_apply_schedule_exception_to_queue_item/);
  assert.match(migration, /CREATE TRIGGER z_materialize_additional_schedule_exceptions/);
  assert.match(migration, /exception_kind = 'adjust'/);
  assert.match(migration, /exception_kind = 'add'/);
  assert.match(migration, /4000000 \\+ row_number\(\)/);
  assert.match(migration, /A daily queue already exists for an affected date/);
});
