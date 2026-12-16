import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { sendAlertEmail, emailConfigured } from "./email.js";

const realFetch = globalThis.fetch;
const env = { ...process.env };
afterEach(() => {
  globalThis.fetch = realFetch;
  process.env = { ...env };
});

const mail = { subject: "s", text: "t", html: "<p>t</p>" };

test("sends nothing without a key or a recipient", async () => {
  delete process.env.RESEND_API_KEY;
  process.env.ALERT_EMAIL_TO = "ops@example.com";
  let called = false;
  globalThis.fetch = (async () => ((called = true), new Response("{}"))) as any;
  assert.equal(emailConfigured(), false);
  assert.equal(await sendAlertEmail(mail), false);
  assert.equal(called, false);
});

test("posts to Resend with the key, sender and every recipient", async () => {
  process.env.RESEND_API_KEY = "test-key";
  process.env.ALERT_EMAIL_TO = "a@example.com, b@example.com";
  delete process.env.ALERT_EMAIL_FROM;
  let req: any;
  globalThis.fetch = (async (url: string, init: any) => ((req = { url, init }), new Response('{"id":"x"}'))) as any;
  assert.equal(await sendAlertEmail(mail), true);
  assert.equal(req.url, "https://api.resend.com/emails");
  assert.equal(req.init.headers.Authorization, "Bearer test-key");
  const body = JSON.parse(req.init.body);
  assert.deepEqual(body.to, ["a@example.com", "b@example.com"]);
  assert.equal(body.from, "StackLens <onboarding@resend.dev>");
  assert.equal(body.subject, "s");
});

test("a refusal or network failure returns false instead of throwing", async () => {
  process.env.RESEND_API_KEY = "test-key";
  process.env.ALERT_EMAIL_TO = "a@example.com";
  globalThis.fetch = (async () => new Response('{"message":"invalid key"}', { status: 401 })) as any;
  assert.equal(await sendAlertEmail(mail), false);
  globalThis.fetch = (async () => {
    throw new Error("offline");
  }) as any;
  assert.equal(await sendAlertEmail(mail), false);
});

test("ALERT_EMAIL=off turns it off", async () => {
  process.env.RESEND_API_KEY = "test-key";
  process.env.ALERT_EMAIL_TO = "a@example.com";
  process.env.ALERT_EMAIL = "off";
  assert.equal(emailConfigured(), false);
  assert.equal(await sendAlertEmail(mail), false);
});

test("the test email says why it was not sent", async () => {
  delete process.env.RESEND_API_KEY;
  process.env.ALERT_EMAIL_TO = "ops@example.com";
  const { sendTestEmail } = await import("./email.js");
  assert.match((await sendTestEmail()).reason ?? "", /RESEND_API_KEY is not set/);

  process.env.RESEND_API_KEY = "test-key";
  delete process.env.ALERT_EMAIL_TO;
  assert.match((await sendTestEmail()).reason ?? "", /ALERT_EMAIL_TO is not set/);

  process.env.ALERT_EMAIL_TO = "someone@example.com";
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ message: "You can only send testing emails to your own email address." }), { status: 403 })) as any;
  const refused = await sendTestEmail();
  assert.equal(refused.ok, false);
  assert.match(refused.reason ?? "", /must be the address you signed up to Resend with/);

  globalThis.fetch = (async () => new Response('{"id":"x"}')) as any;
  assert.deepEqual(await sendTestEmail("devadmin"), { ok: true });
});

test("status masks recipients and never includes the key", async () => {
  process.env.RESEND_API_KEY = "secret-key";
  process.env.ALERT_EMAIL_TO = "selva@example.com";
  const { emailStatus } = await import("./email.js");
  const s = emailStatus();
  assert.deepEqual(s.recipients, ["s•••@example.com"]);
  assert.equal(s.configured, true);
  assert.ok(!JSON.stringify(s).includes("secret-key"));
});
