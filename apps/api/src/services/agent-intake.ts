import { createHash, randomBytes, randomUUID, timingSafeEqual } from "crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { pool } from "../database/db.js";
import { clearUnconfirmableLock } from "./recovery/recovery-engine.js";
import { commandPublicKey } from "./recovery/signing.js";
import { redactDeep } from "./redact.js";

/**
 * Durable, repeat-safe intake for the kiosk edge agent (plan §3, "Durable, repeat-safe intake"
 * and "Fresh, ordered signals"). Every item is saved together with its processing job in one
 * transaction before it's acknowledged; a resent event_id is acknowledged without a new row.
 */

export const LIVE_FRESHNESS_MS = 30_000;
export const MAX_ITEMS_PER_REQUEST = 500;

// ---------- request shapes ----------

const isoDate = z.string().datetime({ offset: true });

const baseItem = z.object({
  event_id: z.string().uuid(),
  boot_id: z.string().min(1).max(64),
  seq: z.number().int().nonnegative(),
  observed_at: isoDate,
});

const telemetryItem = baseItem.extend({
  cpu: z.number().min(0).max(100).nullable().optional(),
  mem: z.number().min(0).max(100).nullable().optional(),
  disk: z.number().min(0).max(100).nullable().optional(),
  net_ok: z.boolean().nullable().optional(),
  app_ready: z.boolean().nullable().optional(),
  app_health_ms: z.number().int().nonnegative().nullable().optional(),
  payment_state: z.string().max(64).nullable().optional(),
  printer_state: z.string().max(64).nullable().optional(),
  spooler_state: z.string().max(64).nullable().optional(),
  extra: z.record(z.unknown()).nullable().optional(),
});

const eventItem = baseItem.extend({
  type: z.string().min(1).max(64),
  severity: z.string().max(32).nullable().optional(),
  payload: z.record(z.unknown()).nullable().optional(),
});

const envelope = <T extends z.ZodTypeAny>(item: T) =>
  z.object({
    lane: z.enum(["live", "replay"]),
    sent_at: isoDate,
    items: z.array(item).min(1).max(MAX_ITEMS_PER_REQUEST),
  });

export const heartbeatRequest = envelope(baseItem);
export const telemetryRequest = envelope(telemetryItem);
export const eventsRequest = envelope(eventItem);

export type IntakeKind = "heartbeat" | "telemetry" | "event";
type AnyItem = z.infer<typeof baseItem> & Partial<z.infer<typeof telemetryItem>> & Partial<z.infer<typeof eventItem>>;

export const enrolRequest = z.object({
  token: z.string().min(10).max(200),
  device_uid: z.string().min(1).max(200),
  hostname: z.string().max(200).optional(),
  os: z.string().max(200).optional(),
  agent_version: z.string().max(64).optional(),
  hardware: z.record(z.unknown()).optional(),
});

// ---------- secrets ----------

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export function newEnrolmentToken(): string {
  return `slk_enr_${randomBytes(24).toString("base64url")}`;
}

function newDeviceKey(): { keyId: string; secret: string } {
  return { keyId: `dk_${randomBytes(8).toString("hex")}`, secret: randomBytes(32).toString("base64url") };
}

// ---------- device authentication ----------

export interface DeviceIdentity {
  kioskId: number;
  credentialId: number;
}

/** Header format: `Authorization: Device <key_id>.<secret>` */
export async function authenticateDevice(header: string | undefined): Promise<DeviceIdentity | null> {
  if (!header?.startsWith("Device ")) return null;
  const value = header.slice("Device ".length).trim();
  const dot = value.indexOf(".");
  if (dot <= 0) return null;
  const keyId = value.slice(0, dot);
  const secret = value.slice(dot + 1);

  const { rows } = await pool.query(
    `SELECT dc.id, dc.kiosk_id, dc.key_hash
       FROM device_credentials dc
      WHERE dc.key_id = $1 AND (dc.revoked_at IS NULL OR dc.revoked_at > NOW())`,
    [keyId],
  );
  if (rows.length === 0) return null;
  const expected = Buffer.from(rows[0].key_hash, "hex");
  const given = Buffer.from(sha256(secret), "hex");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;

  // Best effort; not part of any intake transaction.
  pool.query(`UPDATE device_credentials SET last_used_at = NOW() WHERE id = $1`, [rows[0].id]).catch(() => {});
  return { kioskId: rows[0].kiosk_id, credentialId: rows[0].id };
}

// ---------- device key rotation (plan §6 phase 4, hardening) ----------

/** A new key the agent hasn't confirmed stops working after this long; the old key keeps working. */
export const PROVISIONAL_KEY_HOURS = 24;

/**
 * Step 1: a new key for this kiosk, valid only provisionally. The current key keeps working, so a
 * kiosk that loses the answer (crash, network drop) can't lock itself out; it just rotates again.
 */
export async function rotateDeviceKey(kioskId: number): Promise<{ key_id: string; device_key: string }> {
  const pending = await pool.query(
    `SELECT COUNT(*)::int AS n FROM device_credentials
      WHERE kiosk_id = $1 AND confirmed_at IS NULL AND revoked_at > NOW() AND created_at > NOW() - INTERVAL '1 hour'`,
    [kioskId],
  );
  if (pending.rows[0].n >= 3) throw new EnrolmentError(429, "Too many unconfirmed key rotations; try again later");
  const key = newDeviceKey();
  await pool.query(
    `INSERT INTO device_credentials (kiosk_id, key_id, key_hash, revoked_at)
     VALUES ($1, $2, $3, NOW() + make_interval(hours => $4))`,
    [kioskId, key.keyId, sha256(key.secret), PROVISIONAL_KEY_HOURS],
  );
  return { key_id: key.keyId, device_key: key.secret };
}

/** Step 2, called with the new key: it becomes permanent and every other key of the kiosk stops working. */
export async function confirmDeviceKey(kioskId: number, credentialId: number): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const r = await client.query(
      `UPDATE device_credentials SET revoked_at = NULL, confirmed_at = NOW()
        WHERE id = $1 AND kiosk_id = $2 AND confirmed_at IS NULL RETURNING id`,
      [credentialId, kioskId],
    );
    if (r.rowCount !== 1) {
      await client.query("ROLLBACK");
      return false;
    }
    await client.query(
      `UPDATE device_credentials SET revoked_at = NOW() WHERE kiosk_id = $1 AND id <> $2 AND (revoked_at IS NULL OR revoked_at > NOW())`,
      [kioskId, credentialId],
    );
    await client.query(`UPDATE kiosks SET rotate_key_requested = FALSE, device_key_rotated_at = NOW() WHERE id = $1`, [kioskId]);
    await client.query("COMMIT");
    return true;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// ---------- enrolment ----------

export class EnrolmentError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function enrolDevice(input: z.infer<typeof enrolRequest>) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const tokenRows = await client.query(
      `SELECT et.*, s.store_number
         FROM enrolment_tokens et JOIN stores s ON s.id = et.store_id
        WHERE et.token_hash = $1
        FOR UPDATE OF et`,
      [sha256(input.token)],
    );
    const token = tokenRows.rows[0];
    if (!token) throw new EnrolmentError(401, "Unknown enrolment token");
    if (token.used_at) throw new EnrolmentError(401, "Enrolment token already used");
    if (new Date(token.expires_at).getTime() < Date.now()) throw new EnrolmentError(401, "Enrolment token expired");

    // The device must not already belong to a different kiosk.
    const byDevice = await client.query(`SELECT id, kiosk_number FROM kiosks WHERE device_uid = $1`, [input.device_uid]);
    const existing = await client.query(`SELECT id, store_id FROM kiosks WHERE kiosk_number = $1 FOR UPDATE`, [token.kiosk_number]);

    if (byDevice.rows[0] && byDevice.rows[0].kiosk_number !== token.kiosk_number) {
      throw new EnrolmentError(409, `This device is already enrolled as kiosk ${byDevice.rows[0].kiosk_number}`);
    }
    if (existing.rows[0] && existing.rows[0].store_id !== token.store_id) {
      throw new EnrolmentError(409, `Kiosk ${token.kiosk_number} belongs to another store`);
    }

    const hardware = { ...(input.hardware || {}), hostname: input.hostname, os: input.os };
    let kioskId: number;
    if (existing.rows[0]) {
      kioskId = existing.rows[0].id;
      await client.query(
        `UPDATE kiosks SET device_uid = $2, kiosk_name = COALESCE($3, kiosk_name), agent_version = $4,
                hardware = $5, os_version = COALESCE($6, os_version),
                monitoring_profile_id = COALESCE($7, monitoring_profile_id, (SELECT id FROM monitoring_profiles WHERE name = 'default')),
                enrolled_at = NOW(), status = 'unknown', status_changed_at = NOW(),
                boot_id = NULL, last_live_seq = NULL, updated_at = NOW()
          WHERE id = $1`,
        [kioskId, input.device_uid, token.kiosk_name, input.agent_version ?? null, hardware, input.os ?? null, token.monitoring_profile_id],
      );
      // A re-enrolled kiosk gets a new key; old keys stop working.
      await client.query(`UPDATE device_credentials SET revoked_at = NOW() WHERE kiosk_id = $1 AND (revoked_at IS NULL OR revoked_at > NOW())`, [kioskId]);
    } else {
      const created = await client.query(
        `INSERT INTO kiosks (kiosk_number, store_id, kiosk_name, os_version, device_uid, agent_version, hardware,
                             monitoring_profile_id, enrolled_at, status, status_changed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7,
                 COALESCE($8, (SELECT id FROM monitoring_profiles WHERE name = 'default')), NOW(), 'unknown', NOW())
         RETURNING id`,
        [token.kiosk_number, token.store_id, token.kiosk_name, input.os ?? null, input.device_uid,
         input.agent_version ?? null, hardware, token.monitoring_profile_id],
      );
      kioskId = created.rows[0].id;
    }

    const key = newDeviceKey();
    await client.query(
      `INSERT INTO device_credentials (kiosk_id, key_id, key_hash, confirmed_at) VALUES ($1, $2, $3, NOW())`,
      [kioskId, key.keyId, sha256(key.secret)],
    );
    await client.query(`UPDATE enrolment_tokens SET used_at = NOW(), kiosk_id = $2 WHERE id = $1`, [token.id, kioskId]);
    // Events from the existing inputs that named this exact store and kiosk before it enrolled were
    // saved as unmapped; attach them now (history only, no incidents).
    await client.query(
      `UPDATE source_events se SET kiosk_id = k.id, store_id = k.store_id, mapping = 'mapped'
         FROM kiosks k JOIN stores s ON s.id = k.store_id
        WHERE k.id = $1 AND se.mapping = 'unmapped' AND se.external_store = s.store_number AND se.external_kiosk = k.kiosk_number`,
      [kioskId],
    );
    await client.query("COMMIT");

    return {
      kiosk_id: kioskId,
      kiosk_number: token.kiosk_number,
      store_number: token.store_number,
      key_id: key.keyId,
      device_key: key.secret,
      // The agent pins this key and accepts only commands signed with it (plan §3).
      command_public_key: commandPublicKey(),
    };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// ---------- intake ----------

export interface IntakeResult {
  acked: string[];
  accepted: number;
  duplicates: number;
  live: number;
  replayed: number;
  server_time: string;
}

interface KioskLiveState {
  boot_id: string | null;
  last_live_seq: number | null;
  status: string | null;
}

/**
 * An item counts as live only if it came on the live lane, its clock-corrected observed_at is
 * within 30 s of received_at, and its seq is higher than the last live one for that boot.
 * Everything else is replayed: saved for history, never used for live health (plan §3, §5 rule 15).
 */
function classify(
  lane: "live" | "replay",
  item: AnyItem,
  offsetMs: number,
  receivedAt: number,
  state: KioskLiveState,
): "live" | "replayed" {
  if (lane !== "live") return "replayed";
  const corrected = new Date(item.observed_at).getTime() + offsetMs;
  if (Math.abs(receivedAt - corrected) > LIVE_FRESHNESS_MS) return "replayed";
  if (state.boot_id === item.boot_id && state.last_live_seq !== null && item.seq <= state.last_live_seq) {
    return "replayed";
  }
  return "live";
}

async function recordStatusChange(client: PoolClient, kioskId: number, from: string | null, to: string, reason: string) {
  const eventId = randomUUID();
  await client.query(
    `INSERT INTO device_events (kiosk_id, event_id, boot_id, seq, observed_at, received_at, delivery, type, severity, payload)
     VALUES ($1, $2, 'server', 0, NOW(), NOW(), 'live', 'status_change', $3, $4)`,
    [kioskId, eventId, to === "offline" ? "warning" : "info", { from, to, reason }],
  );
  // The rule engine opens or resolves the offline incident (S3) from this event.
  await client.query(`INSERT INTO processing_jobs (event_id, kiosk_id, kind) VALUES ($1, $2, 'device_event')`, [eventId, kioskId]);
}

export async function ingest(
  kind: IntakeKind,
  kioskId: number,
  request: { lane: "live" | "replay"; sent_at: string; items: AnyItem[] },
  agentVersion?: string,
): Promise<IntakeResult> {
  const receivedAt = Date.now();
  const receivedIso = new Date(receivedAt).toISOString();
  // Kiosk clock offset, estimated from this request (network delay is small next to 30 s).
  const offsetMs = receivedAt - new Date(request.sent_at).getTime();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Serialise requests from one kiosk so live sequence checks see a consistent state.
    const kioskRows = await client.query(
      `SELECT boot_id, last_live_seq, status FROM kiosks WHERE id = $1 FOR UPDATE`,
      [kioskId],
    );
    if (kioskRows.rows.length === 0) throw new Error("Kiosk not found");
    const state: KioskLiveState = {
      boot_id: kioskRows.rows[0].boot_id,
      last_live_seq: kioskRows.rows[0].last_live_seq === null ? null : Number(kioskRows.rows[0].last_live_seq),
      status: kioskRows.rows[0].status,
    };
    const statusBefore = state.status;

    const items = [...request.items].sort((a, b) =>
      a.boot_id === b.boot_id ? a.seq - b.seq : new Date(a.observed_at).getTime() - new Date(b.observed_at).getTime(),
    );

    const result: IntakeResult = { acked: [], accepted: 0, duplicates: 0, live: 0, replayed: 0, server_time: receivedIso };
    let liveSeen = false;
    let liveHealth: "online" | "degraded" | null = null;

    for (const item of items) {
      const delivery = classify(request.lane, item, offsetMs, receivedAt, state);
      let inserted: boolean;

      if (kind === "telemetry") {
        const r = await client.query(
          `INSERT INTO telemetry_samples (kiosk_id, event_id, boot_id, seq, observed_at, received_at, delivery,
                                          cpu, mem, disk, net_ok, app_ready, app_health_ms,
                                          payment_state, printer_state, spooler_state, extra)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
           ON CONFLICT (event_id) DO NOTHING RETURNING id`,
          [kioskId, item.event_id, item.boot_id, item.seq, item.observed_at, receivedIso, delivery,
           item.cpu ?? null, item.mem ?? null, item.disk ?? null, item.net_ok ?? null, item.app_ready ?? null,
           item.app_health_ms ?? null, item.payment_state ?? null, item.printer_state ?? null,
           item.spooler_state ?? null, item.extra ?? null],
        );
        inserted = r.rowCount === 1;
      } else {
        const r = await client.query(
          `INSERT INTO device_events (kiosk_id, event_id, boot_id, seq, observed_at, received_at, delivery, type, severity, payload)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT (event_id) DO NOTHING RETURNING id`,
          [kioskId, item.event_id, item.boot_id, item.seq, item.observed_at, receivedIso, delivery,
           // The agent redacts before sending; this is the server's second pass (plan §6 phase 4).
           kind === "heartbeat" ? "heartbeat" : item.type, item.severity ?? null, item.payload ? redactDeep(item.payload) : null],
        );
        inserted = r.rowCount === 1;
      }

      result.acked.push(item.event_id);
      if (!inserted) {
        result.duplicates++;
        continue;
      }
      result.accepted++;

      // Heartbeats only drive online status; everything else gets a job for the rule engine (phase 2).
      if (kind !== "heartbeat") {
        await client.query(
          `INSERT INTO processing_jobs (event_id, kiosk_id, kind) VALUES ($1, $2, $3)`,
          [item.event_id, kioskId, kind === "telemetry" ? "telemetry" : "device_event"],
        );
      }

      if (delivery === "live") {
        result.live++;
        liveSeen = true;
        state.boot_id = item.boot_id;
        state.last_live_seq = item.seq;
        if (kind === "telemetry") {
          liveHealth = item.app_ready === false || item.net_ok === false ? "degraded" : "online";
          // Latest payment state and lock as the agent read them (shown only; phase 3 acts on them).
          if (item.payment_state) {
            const lock = typeof item.extra?.payment_lock === "string" ? String(item.extra.payment_lock).slice(0, 20) : null;
            await client.query(
              `UPDATE kiosks SET payment_state = $2, payment_state_source = 'agent', payment_state_at = $3,
                      lock_state = COALESCE($4, lock_state), lock_checked_at = CASE WHEN $4::text IS NULL THEN lock_checked_at ELSE $3 END
                WHERE id = $1`,
              [kioskId, item.payment_state, item.observed_at, lock],
            );
          } else if (item.extra?.payment_source === "none") {
            // No payment source on the kiosk (agent 0.5.1+). A journalled lock still comes as "unknown".
            if (item.extra?.payment_lock === "unknown") {
              await client.query(`UPDATE kiosks SET lock_state = 'unknown', lock_checked_at = $2 WHERE id = $1`, [kioskId, item.observed_at]);
            } else {
              await clearUnconfirmableLock(client, kioskId, item.observed_at);
            }
          }
          // What the kiosk app reports about itself (plan §6 phase 4): shown in the support view only.
          const screen = typeof item.extra?.app_screen_state === "string" ? String(item.extra.app_screen_state).slice(0, 32) : null;
          const appVersion = typeof item.extra?.app_version === "string" ? String(item.extra.app_version).slice(0, 64) : null;
          if (screen || appVersion) {
            await client.query(
              `UPDATE kiosks SET screen_state = COALESCE($2, screen_state),
                      screen_state_at = CASE WHEN $2::text IS NULL THEN screen_state_at ELSE $4 END,
                      app_version = COALESCE($3, app_version),
                      app_version_at = CASE WHEN $3::text IS NULL THEN app_version_at ELSE $4 END
                WHERE id = $1`,
              [kioskId, screen, appVersion, new Date(new Date(item.observed_at).getTime() + offsetMs)],
            );
          }
          // The agent's latest validation: what Return to service checks (plan §3, < 60 s old).
          const validation = item.extra?.validation;
          if (validation && typeof validation === "object") {
            await client.query(`UPDATE kiosks SET last_validation = $2, last_validation_at = $3 WHERE id = $1`, [
              kioskId,
              validation,
              new Date(new Date(item.observed_at).getTime() + offsetMs), // on the server's clock
            ]);
          }
        }
      } else {
        result.replayed++;
      }
    }

    if (liveSeen) {
      // Only live items move last_seen_at or status: a replayed backlog never marks a kiosk online.
      let newStatus = statusBefore;
      if (liveHealth) newStatus = liveHealth;
      else if (statusBefore !== "online" && statusBefore !== "degraded") newStatus = "online";

      await client.query(
        `UPDATE kiosks SET last_seen_at = $2, boot_id = $3, last_live_seq = $4, clock_offset_ms = $5,
                agent_version = COALESCE($6, agent_version), status = $7,
                status_changed_at = CASE WHEN status IS DISTINCT FROM $7 THEN NOW() ELSE status_changed_at END
          WHERE id = $1`,
        [kioskId, receivedIso, state.boot_id, state.last_live_seq, Math.round(offsetMs), agentVersion ?? null, newStatus],
      );
      if (newStatus !== statusBefore && newStatus) {
        await recordStatusChange(client, kioskId, statusBefore, newStatus, `live ${kind}`);
      }
    }

    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// ---------- status sweep and retention ----------

/**
 * Marks kiosks offline when no live item arrived for 3 heartbeat intervals (plan §6, phase 1).
 * Returns the number of kiosks that went offline.
 */
export async function sweepOfflineKiosks(): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `UPDATE kiosks k SET status = 'offline', status_changed_at = NOW()
         FROM kiosks prev
         LEFT JOIN monitoring_profiles mp ON mp.id = prev.monitoring_profile_id
        WHERE k.id = prev.id
          AND k.device_uid IS NOT NULL
          AND k.status IN ('online', 'degraded')
          AND k.last_seen_at < NOW() - make_interval(secs => 3 * COALESCE(mp.interval_sec, 15))
        RETURNING k.id, prev.status AS previous_status`,
    );
    for (const row of rows) {
      await recordStatusChange(client, row.id, row.previous_status, "offline", "no live heartbeat for 3 intervals");
    }
    await client.query("COMMIT");
    return rows.length;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export const RETENTION_DAYS = 14;

export async function pruneOldAgentData(): Promise<void> {
  await pool.query(`DELETE FROM telemetry_samples WHERE observed_at < NOW() - make_interval(days => $1)`, [RETENTION_DAYS]);
  await pool.query(
    `DELETE FROM device_events WHERE type = 'heartbeat' AND observed_at < NOW() - make_interval(days => $1)`,
    [RETENTION_DAYS],
  );
  await pool.query(`DELETE FROM source_events WHERE received_at < NOW() - make_interval(days => $1)`, [RETENTION_DAYS]);
}

let sweepTimer: NodeJS.Timeout | null = null;
let pruneTimer: NodeJS.Timeout | null = null;

/** Offline sweep every 10 s keeps offline detection under 60 s (3 × 15 s + 10 s). */
export function startKioskStatusJobs(): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    sweepOfflineKiosks()
      .then((n) => n > 0 && console.log(`📴 [Fleet] ${n} kiosk(s) marked offline`))
      .catch((err) => console.error("❌ [Fleet] Offline sweep failed:", err));
  }, 10_000);
  pruneTimer = setInterval(() => {
    pruneOldAgentData().catch((err) => console.error("❌ [Fleet] Retention prune failed:", err));
  }, 60 * 60 * 1000);
}
