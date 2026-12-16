import { test } from "node:test";
import assert from "node:assert/strict";
import { buildIncidentMessage } from "./incident-alerts.js";

const incident: any = {
  id: 7,
  status: "ongoing",
  startedAt: "2026-12-16T03:21:02.000Z",
  services: ["orders-db", "orders-db-client"],
  members: [
    { errorId: 1, service: "orders-db", severity: "high", message: 'database "orders" is not <accepting> connections', firstSeenAt: "2026-12-16T03:21:02.000Z", occurrences: 4 },
    { errorId: 2, service: "orders-db-client", severity: "critical", message: "Database connection failed", firstSeenAt: "2026-12-16T03:21:03.000Z", occurrences: 1 },
  ],
  resolution: null,
};

test("a new-incident alert lists errors in order, marks where it started, and escapes Slack markup", () => {
  const { text, blocks } = buildIncidentMessage(incident, "opened", { baseUrl: "https://stacklens.test" });
  const body = JSON.stringify(blocks);
  assert.match(text, /New incident #7: 2 errors across 2 services — started with orders-db:/);
  assert.match(body, /🔴/); // worst member is critical
  assert.match(body, /\*Started here\* `\+0s` \*orders-db\*/);
  assert.match(body, /`\+1s` \*orders-db-client\*/);
  assert.match(body, /&lt;accepting&gt;/);
  assert.match(body, /×4/);
  assert.match(body, /https:\/\/stacklens.test\/incidents\?id=7/);
});

test("growing, ended and resolved alerts say what changed; no link without STACKLENS_URL", () => {
  assert.match(buildIncidentMessage(incident, "grew", { newErrors: 1 }).text, /is growing: 1 more error \(2 in all\)/);
  assert.match(buildIncidentMessage(incident, "ended").text, /gone quiet/);
  const resolved = buildIncidentMessage({ ...incident, status: "resolved", resolution: { by: "devadmin", note: "re-enabled connections" } }, "resolved");
  assert.match(resolved.text, /resolved by devadmin/);
  assert.match(JSON.stringify(resolved.blocks), /re-enabled connections/);
  assert.doesNotMatch(JSON.stringify(resolved.blocks), /View incident/);
});
