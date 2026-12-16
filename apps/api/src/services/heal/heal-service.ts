import { createHash, randomBytes } from "crypto";
import { pool } from "../../database/db.js";

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Auto-heal: StackLens proposes a fixed, pre-approved action when an error matches a runbook, a person
 * approves it, and a runner next to the workload carries it out. StackLens then checks whether the error
 * stopped recurring.
 *
 * Commands suggested by the AI are never run. Runbooks can only use the actions in ACTIONS, and the runner
 * checks the action, container and path again before doing anything.
 *
 * Action states:
 *   proposed → approved → running → succeeded → fixed | not_fixed
 *   proposed → rejected | expired          running → failed
 */

export const ACTIONS = ["restart_container", "clear_directory"] as const;
export type HealAction = (typeof ACTIONS)[number];

export const ACTION_LABELS: Record<HealAction, string> = {
  restart_container: "Restart container",
  clear_directory: "Clear a temporary folder in a container",
};

/** clear_directory may only empty folders under these, never the folder itself or anything mounted inside. */
export const CLEARABLE_ROOTS = ["/tmp", "/var/tmp", "/var/cache"];

export const OPEN_STATES = ["proposed", "approved", "running", "succeeded"] as const;
export const FINAL_STATES = ["fixed", "not_fixed", "failed", "rejected", "expired"] as const;

/** A line that arrives this long after the action finished counts as the error coming back. */
const VERIFY_GRACE_SECONDS = 20;
const RUNNING_TIMEOUT_MINUTES = 5;
const PROPOSAL_TTL_HOURS = 24;

export class HealError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const CONTAINER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** Rejects paths the runner would refuse anyway: relative, "..", or outside CLEARABLE_ROOTS. */
export function checkClearablePath(path: string): string {
  const p = path.trim().replace(/\/+$/, "");
  if (!p.startsWith("/") || p.split("/").includes("..") || /[\0\n]/.test(p)) {
    throw new HealError(400, "Use an absolute folder path without '..'");
  }
  const ok = CLEARABLE_ROOTS.some((root) => p === root || p.startsWith(root + "/"));
  if (!ok) throw new HealError(400, `Only folders under ${CLEARABLE_ROOTS.join(", ")} can be cleared`);
  return p;
}

export function checkTarget(target: string): string {
  const t = target.trim();
  if (!CONTAINER_NAME.test(t)) throw new HealError(400, "Container name: letters, digits, dots, dashes or underscores");
  return t;
}

// ---------- runners ----------

export interface Runner {
  id: number;
  name: string;
  tokenPrefix: string;
  isActive: boolean;
  createdAt: string;
  lastSeenAt: string | null;
}

const RUNNER_COLUMNS = `id, name, token_prefix AS "tokenPrefix", is_active AS "isActive", created_at AS "createdAt",
  last_seen_at AS "lastSeenAt"`;

function newRunnerToken(): string {
  return `slr_${randomBytes(24).toString("base64url")}`;
}

export async function listRunners(): Promise<Runner[]> {
  const { rows } = await pool.query(`SELECT ${RUNNER_COLUMNS} FROM heal_runners ORDER BY created_at DESC`);
  return rows;
}

/** Returns the token once; only its hash is stored. */
export async function createRunner(name: string, userId?: number) {
  const token = newRunnerToken();
  try {
    const { rows } = await pool.query(
      `INSERT INTO heal_runners (name, token_hash, token_prefix, created_by) VALUES ($1, $2, $3, $4) RETURNING ${RUNNER_COLUMNS}`,
      [name, hashToken(token), token.slice(0, 12), userId ?? null],
    );
    return { runner: rows[0] as Runner, token };
  } catch (err: any) {
    if (err?.code === "23505") throw new HealError(409, "A runner with that name already exists");
    throw err;
  }
}

export async function rotateRunnerToken(id: number) {
  const token = newRunnerToken();
  const { rows } = await pool.query(
    `UPDATE heal_runners SET token_hash = $2, token_prefix = $3 WHERE id = $1 RETURNING ${RUNNER_COLUMNS}`,
    [id, hashToken(token), token.slice(0, 12)],
  );
  if (!rows[0]) throw new HealError(404, "Runner not found");
  return { runner: rows[0] as Runner, token };
}

export async function deleteRunner(id: number) {
  const { rowCount } = await pool.query(`DELETE FROM heal_runners WHERE id = $1`, [id]);
  if (!rowCount) throw new HealError(404, "Runner not found");
}

export async function findRunnerByToken(token: string): Promise<Runner | null> {
  if (!token.startsWith("slr_")) return null;
  const { rows } = await pool.query(
    `UPDATE heal_runners SET last_seen_at = NOW() WHERE token_hash = $1 RETURNING ${RUNNER_COLUMNS}`,
    [hashToken(token)],
  );
  return rows[0] ?? null;
}

// ---------- runbooks ----------

export interface Runbook {
  id: number;
  name: string;
  enabled: boolean;
  matchText: string;
  matchService: string | null;
  action: HealAction;
  target: string;
  path: string | null;
  runnerId: number | null;
  maxPerHour: number;
  cooldownMinutes: number;
  verifyMinutes: number;
}

export type RunbookInput = Omit<Runbook, "id">;

const RUNBOOK_COLUMNS = `id, name, enabled, match_text AS "matchText", match_service AS "matchService", action, target, path,
  runner_id AS "runnerId", max_per_hour AS "maxPerHour", cooldown_minutes AS "cooldownMinutes", verify_minutes AS "verifyMinutes"`;

let runbookCache: { at: number; list: Runbook[] } | null = null;

export async function listRunbooks(): Promise<Runbook[]> {
  const { rows } = await pool.query(`SELECT ${RUNBOOK_COLUMNS} FROM heal_runbooks ORDER BY name`);
  return rows;
}

async function enabledRunbooks(): Promise<Runbook[]> {
  if (runbookCache && Date.now() - runbookCache.at < 30_000) return runbookCache.list;
  const list = (await listRunbooks()).filter((r) => r.enabled);
  runbookCache = { at: Date.now(), list };
  return list;
}

function normaliseRunbook(input: RunbookInput): RunbookInput {
  const out = { ...input, target: checkTarget(input.target) };
  out.matchText = input.matchText.trim();
  if (!out.matchText) throw new HealError(400, "Say which error text this runbook matches");
  out.matchService = input.matchService?.trim() || null;
  out.path = input.action === "clear_directory" ? checkClearablePath(input.path ?? "") : null;
  if (!out.runnerId) throw new HealError(400, "Pick the runner that will carry this out");
  return out;
}

export async function saveRunbook(input: RunbookInput, id?: number, userId?: number): Promise<Runbook> {
  const r = normaliseRunbook(input);
  const values = [r.name, r.enabled, r.matchText, r.matchService, r.action, r.target, r.path, r.runnerId,
    r.maxPerHour, r.cooldownMinutes, r.verifyMinutes];
  try {
    const { rows } = id
      ? await pool.query(
          `UPDATE heal_runbooks SET name=$1, enabled=$2, match_text=$3, match_service=$4, action=$5, target=$6, path=$7,
             runner_id=$8, max_per_hour=$9, cooldown_minutes=$10, verify_minutes=$11, updated_at=NOW()
           WHERE id=$12 RETURNING ${RUNBOOK_COLUMNS}`,
          [...values, id],
        )
      : await pool.query(
          `INSERT INTO heal_runbooks (name, enabled, match_text, match_service, action, target, path, runner_id,
             max_per_hour, cooldown_minutes, verify_minutes, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ${RUNBOOK_COLUMNS}`,
          [...values, userId ?? null],
        );
    if (!rows[0]) throw new HealError(404, "Runbook not found");
    runbookCache = null;
    return rows[0];
  } catch (err: any) {
    if (err?.code === "23505") throw new HealError(409, "A runbook with that name already exists");
    if (err?.code === "23503") throw new HealError(400, "That runner no longer exists");
    throw err;
  }
}

export async function deleteRunbook(id: number) {
  const { rowCount } = await pool.query(`DELETE FROM heal_runbooks WHERE id = $1`, [id]);
  if (!rowCount) throw new HealError(404, "Runbook not found");
  runbookCache = null;
}

/** Case-insensitive text match on the message; the service, when set, must match exactly. */
export function runbookMatches(rb: Pick<Runbook, "matchText" | "matchService">, error: { message: string; service?: string }): boolean {
  if (rb.matchService && rb.matchService.toLowerCase() !== (error.service ?? "").toLowerCase()) return false;
  return error.message.toLowerCase().includes(rb.matchText.toLowerCase());
}

/** Enabled runbooks that would act on this error (used to tell the AI and the reader that a fix is already set up). */
export async function matchingRunbooks(error: { message: string; service?: string }): Promise<Runbook[]> {
  return (await enabledRunbooks()).filter((rb) => runbookMatches(rb, error));
}

// ---------- master switch ----------

export interface HealSettings {
  enabled: boolean;
  updatedByName: string | null;
  updatedAt: string | null;
}

let settingsCache: { at: number; value: HealSettings } | null = null;

/** Whether auto-heal is on. Off: no new proposals, no approvals, and runners are handed nothing. */
export async function healSettings(): Promise<HealSettings> {
  if (settingsCache && Date.now() - settingsCache.at < 5_000) return settingsCache.value;
  const { rows } = await pool.query(
    `SELECT s.enabled, u.username AS "updatedByName", s.updated_at AS "updatedAt"
       FROM heal_settings s LEFT JOIN users u ON u.id = s.updated_by WHERE s.id = 1`,
  );
  const value: HealSettings = rows[0] ?? { enabled: true, updatedByName: null, updatedAt: null };
  settingsCache = { at: Date.now(), value };
  return value;
}

export async function setHealEnabled(enabled: boolean, userId?: number): Promise<HealSettings> {
  await pool.query(
    `INSERT INTO heal_settings (id, enabled, updated_by, updated_at) VALUES (1, $1, $2, NOW())
       ON CONFLICT (id) DO UPDATE SET enabled = $1, updated_by = $2, updated_at = NOW()`,
    [enabled, userId ?? null],
  );
  settingsCache = null;
  console.log(`[heal] auto-heal turned ${enabled ? "on" : "off"}${userId ? ` by user ${userId}` : ""}`);
  return healSettings();
}

/** Clears the cached switch (tests). */
export function _resetHealSettingsCache() {
  settingsCache = null;
}

// ---------- actions ----------

export interface ActionRow {
  id: number;
  runbookId: number | null;
  runbookName: string;
  errorLogId: number | null;
  runnerId: number | null;
  runnerName: string | null;
  action: HealAction;
  target: string;
  path: string | null;
  status: string;
  proposedAt: string;
  decidedBy: number | null;
  decidedByName: string | null;
  decidedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  verifyAfter: string | null;
  verifiedAt: string | null;
  result: string | null;
  errorMessage: string | null;
  /** Whether the error this action was for has since been resolved (by hand or with its incident). */
  errorResolved: boolean;
}

const ACTION_SELECT = `SELECT a.id, a.runbook_id AS "runbookId", a.runbook_name AS "runbookName", a.error_log_id AS "errorLogId",
    a.runner_id AS "runnerId", r.name AS "runnerName", a.action, a.target, a.path, a.status, a.proposed_at AS "proposedAt",
    a.decided_by AS "decidedBy", u.username AS "decidedByName", a.decided_at AS "decidedAt", a.started_at AS "startedAt",
    a.finished_at AS "finishedAt", a.verify_after AS "verifyAfter", a.verified_at AS "verifiedAt", a.result,
    LEFT(e.message, 300) AS "errorMessage", COALESCE(e.resolved, FALSE) AS "errorResolved"
  FROM heal_actions a
  LEFT JOIN heal_runners r ON r.id = a.runner_id
  LEFT JOIN users u ON u.id = a.decided_by
  LEFT JOIN error_logs e ON e.id = a.error_log_id`;

export async function listActions(opts: { errorId?: number; status?: string; limit?: number } = {}): Promise<ActionRow[]> {
  const where: string[] = [];
  const args: unknown[] = [];
  if (opts.errorId) {
    args.push(opts.errorId);
    where.push(`a.error_log_id = $${args.length}`);
  }
  if (opts.status) {
    args.push(opts.status);
    where.push(`a.status = $${args.length}`);
  }
  args.push(Math.min(Math.max(opts.limit ?? 50, 1), 200));
  const { rows } = await pool.query(
    `${ACTION_SELECT} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY a.id DESC LIMIT $${args.length}`,
    args,
  );
  return rows;
}

/**
 * Proposes the matching runbooks' actions for errors that just arrived (new or recurring), unless:
 * - an action for the same runbook and error is still open, or it already did not fix the error (escalated);
 * - the runbook acted within its cooldown, or reached its hourly limit.
 */
export async function proposeForErrors(errors: { errorId: number; message: string; service?: string }[]): Promise<number> {
  if (errors.length === 0) return 0;
  if (!(await healSettings()).enabled) return 0;
  const runbooks = await enabledRunbooks();
  if (runbooks.length === 0) return 0;
  let proposed = 0;
  for (const e of errors) {
    for (const rb of runbooks) {
      if (!runbookMatches(rb, e)) continue;
      const { rowCount } = await pool.query(
        `INSERT INTO heal_actions (runbook_id, runbook_name, error_log_id, runner_id, action, target, path)
         SELECT $1, $2, $3, $4, $5, $6, $7
         WHERE NOT EXISTS (
             SELECT 1 FROM heal_actions WHERE runbook_id = $1 AND error_log_id = $3
               AND status IN ('proposed','approved','running','succeeded','not_fixed'))
           AND NOT EXISTS (
             SELECT 1 FROM heal_actions WHERE runbook_id = $1
               AND COALESCE(finished_at, decided_at, proposed_at) > NOW() - make_interval(mins => $8))
           AND (SELECT COUNT(*) FROM heal_actions WHERE runbook_id = $1 AND status <> 'rejected'
                  AND proposed_at > NOW() - INTERVAL '1 hour') < $9`,
        [rb.id, rb.name, e.errorId, rb.runnerId, rb.action, rb.target, rb.path, rb.cooldownMinutes, rb.maxPerHour],
      );
      proposed += rowCount ?? 0;
    }
  }
  return proposed;
}

export async function decide(id: number, approve: boolean, userId: number): Promise<ActionRow> {
  // Rejecting is always allowed; approving waits until auto-heal is on again.
  if (approve && !(await healSettings()).enabled) {
    throw new HealError(409, "Auto-heal is turned off. Turn it on to approve fixes, or reject this one.");
  }
  const { rowCount } = await pool.query(
    `UPDATE heal_actions SET status = $2, decided_by = $3, decided_at = NOW() WHERE id = $1 AND status = 'proposed'`,
    [id, approve ? "approved" : "rejected", userId],
  );
  if (!rowCount) throw new HealError(409, "This action is no longer waiting for a decision");
  return (await pool.query(`${ACTION_SELECT} WHERE a.id = $1`, [id])).rows[0];
}

/** Hands a runner its approved actions and marks them running. */
export async function claimActions(runnerId: number) {
  // Switched off: approved actions wait here until auto-heal is turned back on.
  if (!(await healSettings()).enabled) return [];
  const { rows } = await pool.query(
    `UPDATE heal_actions SET status = 'running', started_at = NOW()
      WHERE id IN (SELECT id FROM heal_actions WHERE status = 'approved' AND runner_id = $1
                   ORDER BY id LIMIT 5 FOR UPDATE SKIP LOCKED)
      RETURNING id, action, target, path`,
    [runnerId],
  );
  return rows as { id: number; action: HealAction; target: string; path: string | null }[];
}

/**
 * Records a runner's result. The finish time is the claim time plus how long the runner says the action took
 * (both on StackLens's clock), so a result reported late, after retries, still verifies from the right moment.
 */
export async function reportResult(runnerId: number, id: number, ok: boolean, output: string, durationMs?: number) {
  const { rowCount } = await pool.query(
    `WITH t AS (SELECT LEAST(NOW(), started_at + make_interval(secs => $5::float8 / 1000)) AS done
                  FROM heal_actions WHERE id = $1)
     UPDATE heal_actions a SET status = $3, finished_at = t.done, result = $4,
        verify_after = CASE WHEN $3 = 'succeeded'
          THEN t.done + make_interval(mins => COALESCE((SELECT verify_minutes FROM heal_runbooks WHERE id = a.runbook_id), 2))
          END
       FROM t
      WHERE a.id = $1 AND a.runner_id = $2 AND a.status = 'running'`,
    [id, runnerId, ok ? "succeeded" : "failed", output.slice(0, 2000), Math.max(0, Math.min(durationMs ?? 1e12, 1e12))],
  );
  if (!rowCount) throw new HealError(409, "This action is not running on this runner");
}

/**
 * Checks finished actions once their verify time has passed: if the error was seen again after the action
 * (allowing for lines already on their way), it did not fix it, and the error is escalated.
 * Also fails actions a runner took but never reported, and expires old proposals.
 */
export async function verifyDue(): Promise<{ fixed: number; notFixed: number }> {
  await pool.query(
    `UPDATE heal_actions SET status = 'failed', finished_at = NOW(), result = 'The runner did not report back in time'
      WHERE status = 'running' AND started_at < NOW() - make_interval(mins => $1)`,
    [RUNNING_TIMEOUT_MINUTES],
  );
  await pool.query(
    `UPDATE heal_actions SET status = 'expired' WHERE status = 'proposed' AND proposed_at < NOW() - make_interval(hours => $1)`,
    [PROPOSAL_TTL_HOURS],
  );
  const { rows } = await pool.query(
    `UPDATE heal_actions a SET verified_at = NOW(),
        status = CASE WHEN e.last_seen_at IS NOT NULL
                       AND e.last_seen_at > a.finished_at + make_interval(secs => $1) THEN 'not_fixed' ELSE 'fixed' END
       FROM error_logs e
      WHERE a.status = 'succeeded' AND a.verify_after <= NOW() AND e.id = a.error_log_id
      RETURNING a.id, a.status, a.runbook_name AS "runbookName", a.target, e.message, e.severity, e.error_type AS "errorType"`,
    [VERIFY_GRACE_SECONDS],
  );
  // An action whose error row is gone (retention) cannot be checked.
  await pool.query(
    `UPDATE heal_actions SET status = 'fixed', verified_at = NOW(), result = COALESCE(result, '') || ' (error no longer stored)'
      WHERE status = 'succeeded' AND verify_after <= NOW() AND error_log_id IS NULL`,
  );
  const notFixed = rows.filter((r: any) => r.status === "not_fixed");
  for (const r of notFixed) await escalate(r);
  return { fixed: rows.length - notFixed.length, notFixed: notFixed.length };
}

async function escalate(r: { id: number; runbookName: string; target: string; message: string; severity: string; errorType: string }) {
  console.warn(`[heal] Action #${r.id} (${r.runbookName} on ${r.target}) did not stop the error: ${r.message.slice(0, 200)}`);
  const summary = `Auto-heal "${r.runbookName}" ran on ${r.target} but the error is still happening`;
  try {
    const { slackService } = await import("../slack-integration.js");
    await slackService.notifyError({
      severity: r.severity || "high",
      errorType: r.errorType || "Auto-heal",
      message: `${summary}: ${r.message.slice(0, 300)}`,
    });
  } catch {
    // Slack not configured: the action stays marked "not fixed" on the page.
  }
  const { sendAlertEmail, html } = await import("../notify/email.js");
  const base = (process.env.STACKLENS_URL || "").replace(/\/+$/, "");
  const error = r.message.slice(0, 1000);
  await sendAlertEmail({
    subject: `[StackLens] Auto-heal did not fix: ${r.runbookName} on ${r.target}`,
    text: `${summary}.\n\nError: ${error}\nAction #${r.id}, severity ${r.severity || "high"}.${base ? `\n\nReview it: ${base}/admin` : ""}`,
    html:
      `<h2 style="font-family:sans-serif;margin:0 0 8px">${html(summary)}</h2>` +
      `<p style="font-family:sans-serif">Action #${r.id}, severity ${html(r.severity || "high")}.</p>` +
      `<pre style="background:#f6f6f6;padding:8px;white-space:pre-wrap">${html(error)}</pre>` +
      (base ? `<p style="font-family:sans-serif"><a href="${html(base)}/admin">Open StackLens</a></p>` : ""),
  });
}

let timer: NodeJS.Timeout | null = null;

export function startHealVerifier(intervalMs = 15_000) {
  if (timer) return;
  timer = setInterval(() => {
    verifyDue().catch((err) => console.error("[heal] verify failed:", err));
  }, intervalMs);
  timer.unref?.();
}
