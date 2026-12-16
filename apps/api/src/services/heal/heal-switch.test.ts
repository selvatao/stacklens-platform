import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { pool } from "../../database/db.js";
import { claimActions, decide, proposeForErrors, setHealEnabled, _resetHealSettingsCache, HealError } from "./heal-service.js";

const realQuery = pool.query.bind(pool);
afterEach(() => {
  (pool as any).query = realQuery;
  _resetHealSettingsCache();
});

/** Fakes the database: the switch row says `enabled`, and any other query is recorded. */
function fakeDb(enabled: boolean) {
  const other: string[] = [];
  (pool as any).query = async (sql: string) => {
    if (/FROM heal_settings/.test(sql)) return { rows: [{ enabled, updatedByName: null, updatedAt: null }] };
    if (/INSERT INTO heal_settings/.test(sql)) return { rows: [], rowCount: 1 };
    other.push(sql.trim().split(/\s+/).slice(0, 3).join(" "));
    return { rows: [], rowCount: 0 };
  };
  return other;
}

test("switched off: no proposals, nothing handed to runners, approving refused", async () => {
  const other = fakeDb(false);
  assert.equal(await proposeForErrors([{ errorId: 1, message: "No space left on device", service: "checkout-app" }]), 0);
  assert.deepEqual(await claimActions(1), []);
  await assert.rejects(decide(5, true, 1), (err: any) => err instanceof HealError && err.status === 409 && /turned off/.test(err.message));
  assert.deepEqual(other, [], "nothing else touched the database");
});

test("switched off: rejecting still works", async () => {
  const other = fakeDb(false);
  await assert.rejects(decide(5, false, 1), (err: any) => err instanceof HealError && /no longer waiting/.test(err.message));
  assert.equal(other.length, 1, "the reject update ran");
});

test("switched on: runners are asked for approved actions", async () => {
  const other = fakeDb(true);
  await claimActions(1);
  assert.ok(other.some((q) => q.startsWith("UPDATE heal_actions")));
});

test("turning it off is saved and read back fresh", async () => {
  let saved: unknown[] | undefined;
  (pool as any).query = async (sql: string, args?: unknown[]) => {
    if (/INSERT INTO heal_settings/.test(sql)) { saved = args; return { rows: [], rowCount: 1 }; }
    return { rows: [{ enabled: false, updatedByName: "devadmin", updatedAt: "2026-12-16T00:00:00Z" }] };
  };
  const s = await setHealEnabled(false, 7);
  assert.deepEqual(saved, [false, 7]);
  assert.equal(s.enabled, false);
  assert.equal(s.updatedByName, "devadmin");
});
