import { pool } from "./db.js";

/**
 * Tables for the kiosk self-healing POC, phase 1 (docs/kiosk-self-healing-poc-plan.md §4).
 * Idempotent: safe to run on every start. Keep in step with packages/shared/src/postgres-schema.ts.
 * New columns use timestamptz so they don't depend on the database time zone.
 * Phase 2 adds incidents, their timeline, the notification outbox and prediction signals.
 * Tables for phase 3 (playbooks, recovery, approvals) are added with that phase.
 */
const KIOSK_SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS customers (
     id SERIAL PRIMARY KEY,
     name TEXT NOT NULL UNIQUE,
     created_at TIMESTAMPTZ DEFAULT NOW()
   )`,
  `ALTER TABLE stores ADD COLUMN IF NOT EXISTS customer_id INTEGER REFERENCES customers(id)`,

  `CREATE TABLE IF NOT EXISTS monitoring_profiles (
     id SERIAL PRIMARY KEY,
     name TEXT NOT NULL UNIQUE,
     interval_sec INTEGER NOT NULL DEFAULT 15,
     thresholds JSONB NOT NULL DEFAULT '{}'::jsonb,
     watched_processes JSONB NOT NULL DEFAULT '[]'::jsonb,
     printers JSONB NOT NULL DEFAULT '[]'::jsonb,
     app_health_url TEXT,
     app_log_path TEXT,
     created_at TIMESTAMPTZ DEFAULT NOW()
   )`,
  `INSERT INTO monitoring_profiles (name, interval_sec, thresholds)
     VALUES ('default', 15, '{"cpu_pct": 90, "mem_pct": 90, "disk_pct": 90}'::jsonb)
     ON CONFLICT (name) DO NOTHING`,

  `ALTER TABLE kiosks
     ADD COLUMN IF NOT EXISTS device_uid TEXT UNIQUE,
     ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'unknown',
     ADD COLUMN IF NOT EXISTS status_changed_at TIMESTAMPTZ,
     ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ,
     ADD COLUMN IF NOT EXISTS boot_id TEXT,
     ADD COLUMN IF NOT EXISTS last_live_seq BIGINT,
     ADD COLUMN IF NOT EXISTS clock_offset_ms INTEGER,
     ADD COLUMN IF NOT EXISTS agent_version TEXT,
     ADD COLUMN IF NOT EXISTS hardware JSONB,
     ADD COLUMN IF NOT EXISTS monitoring_profile_id INTEGER REFERENCES monitoring_profiles(id),
     ADD COLUMN IF NOT EXISTS enrolled_at TIMESTAMPTZ,
     ADD COLUMN IF NOT EXISTS payment_state TEXT,
     ADD COLUMN IF NOT EXISTS payment_state_source TEXT,
     ADD COLUMN IF NOT EXISTS payment_state_at TIMESTAMPTZ,
     ADD COLUMN IF NOT EXISTS app_transaction_state TEXT,
     ADD COLUMN IF NOT EXISTS lock_state TEXT DEFAULT 'none',
     ADD COLUMN IF NOT EXISTS lock_owner_tag TEXT,
     ADD COLUMN IF NOT EXISTS lock_checked_at TIMESTAMPTZ`,

  `CREATE TABLE IF NOT EXISTS enrolment_tokens (
     id SERIAL PRIMARY KEY,
     token_hash TEXT NOT NULL UNIQUE,
     store_id INTEGER NOT NULL REFERENCES stores(id),
     kiosk_number TEXT NOT NULL,
     kiosk_name TEXT,
     monitoring_profile_id INTEGER REFERENCES monitoring_profiles(id),
     created_by INTEGER REFERENCES users(id),
     created_at TIMESTAMPTZ DEFAULT NOW(),
     expires_at TIMESTAMPTZ NOT NULL,
     used_at TIMESTAMPTZ,
     kiosk_id INTEGER REFERENCES kiosks(id)
   )`,

  `CREATE TABLE IF NOT EXISTS device_credentials (
     id SERIAL PRIMARY KEY,
     kiosk_id INTEGER NOT NULL REFERENCES kiosks(id),
     key_id TEXT NOT NULL UNIQUE,
     key_hash TEXT NOT NULL,
     created_at TIMESTAMPTZ DEFAULT NOW(),
     last_used_at TIMESTAMPTZ,
     revoked_at TIMESTAMPTZ
   )`,

  // Partitioning by day (plan §3) is deferred: Postgres needs the partition key in every
  // unique index, which would weaken the event_id duplicate check. Retention runs as a delete.
  `CREATE TABLE IF NOT EXISTS telemetry_samples (
     id BIGSERIAL PRIMARY KEY,
     kiosk_id INTEGER NOT NULL REFERENCES kiosks(id),
     event_id UUID NOT NULL UNIQUE,
     boot_id TEXT NOT NULL,
     seq BIGINT NOT NULL,
     observed_at TIMESTAMPTZ NOT NULL,
     received_at TIMESTAMPTZ NOT NULL,
     delivery TEXT NOT NULL,
     cpu REAL,
     mem REAL,
     disk REAL,
     net_ok BOOLEAN,
     app_ready BOOLEAN,
     app_health_ms INTEGER,
     payment_state TEXT,
     printer_state TEXT,
     spooler_state TEXT,
     extra JSONB
   )`,
  `CREATE INDEX IF NOT EXISTS telemetry_samples_kiosk_observed_idx ON telemetry_samples (kiosk_id, observed_at)`,

  `CREATE TABLE IF NOT EXISTS device_events (
     id BIGSERIAL PRIMARY KEY,
     kiosk_id INTEGER NOT NULL REFERENCES kiosks(id),
     event_id UUID NOT NULL UNIQUE,
     boot_id TEXT NOT NULL,
     seq BIGINT NOT NULL,
     observed_at TIMESTAMPTZ NOT NULL,
     received_at TIMESTAMPTZ NOT NULL,
     delivery TEXT NOT NULL,
     type TEXT NOT NULL,
     severity TEXT,
     payload JSONB
   )`,
  `CREATE INDEX IF NOT EXISTS device_events_kiosk_observed_idx ON device_events (kiosk_id, observed_at)`,

  `CREATE TABLE IF NOT EXISTS processing_jobs (
     id BIGSERIAL PRIMARY KEY,
     event_id UUID NOT NULL,
     kiosk_id INTEGER REFERENCES kiosks(id),
     kind TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'pending',
     attempts INTEGER NOT NULL DEFAULT 0,
     last_error TEXT,
     created_at TIMESTAMPTZ DEFAULT NOW(),
     updated_at TIMESTAMPTZ DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS processing_jobs_status_idx ON processing_jobs (status, id)`,

  `CREATE TABLE IF NOT EXISTS source_identity_map (
     id SERIAL PRIMARY KEY,
     source_type TEXT NOT NULL,
     external_store TEXT,
     external_kiosk TEXT,
     kiosk_id INTEGER REFERENCES kiosks(id),
     created_by INTEGER REFERENCES users(id),
     created_at TIMESTAMPTZ DEFAULT NOW()
   )`,

  // ---------- phase 2: detection, incidents and alerts ----------
  `CREATE TABLE IF NOT EXISTS incidents (
     id SERIAL PRIMARY KEY,
     scope TEXT NOT NULL DEFAULT 'kiosk',
     kiosk_id INTEGER REFERENCES kiosks(id),
     store_id INTEGER REFERENCES stores(id),
     parent_incident_id INTEGER REFERENCES incidents(id),
     rule_id TEXT NOT NULL,
     type TEXT NOT NULL,
     severity TEXT NOT NULL,
     status TEXT NOT NULL,
     source TEXT NOT NULL DEFAULT 'agent',
     occurred_offline BOOLEAN NOT NULL DEFAULT FALSE,
     title TEXT NOT NULL,
     details JSONB,
     dedup_key TEXT NOT NULL,
     event_count INTEGER NOT NULL DEFAULT 1,
     opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     alert_after TIMESTAMPTZ,
     alerted_at TIMESTAMPTZ,
     last_fault_at TIMESTAMPTZ,
     resolved_at TIMESTAMPTZ,
     resolution TEXT,
     hold_active BOOLEAN NOT NULL DEFAULT FALSE,
     hold_released_by INTEGER REFERENCES users(id),
     hold_released_at TIMESTAMPTZ,
     rca JSONB,
     rca_status TEXT NOT NULL DEFAULT 'pending',
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  // One unresolved incident per kiosk and fault (or per store and fault class).
  `CREATE UNIQUE INDEX IF NOT EXISTS incidents_active_dedup_idx ON incidents (dedup_key) WHERE resolved_at IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS incidents_offline_dedup_idx ON incidents (dedup_key) WHERE occurred_offline`,
  `CREATE INDEX IF NOT EXISTS incidents_store_type_idx ON incidents (store_id, type, opened_at)`,
  `CREATE INDEX IF NOT EXISTS incidents_status_idx ON incidents (status, alert_after)`,

  `CREATE TABLE IF NOT EXISTS incident_timeline (
     id BIGSERIAL PRIMARY KEY,
     incident_id INTEGER NOT NULL REFERENCES incidents(id),
     at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     kind TEXT NOT NULL,
     detail JSONB
   )`,
  `CREATE INDEX IF NOT EXISTS incident_timeline_incident_idx ON incident_timeline (incident_id, at)`,

  `CREATE TABLE IF NOT EXISTS notification_outbox (
     id BIGSERIAL PRIMARY KEY,
     incident_id INTEGER NOT NULL REFERENCES incidents(id),
     channel TEXT NOT NULL,
     notification_type TEXT NOT NULL,
     idempotency_key TEXT NOT NULL UNIQUE,
     status TEXT NOT NULL DEFAULT 'pending',
     attempts INTEGER NOT NULL DEFAULT 0,
     ambiguous BOOLEAN NOT NULL DEFAULT FALSE,
     provider_ref TEXT,
     last_error TEXT,
     next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     last_attempt_at TIMESTAMPTZ,
     delivered_at TIMESTAMPTZ,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS notification_outbox_due_idx ON notification_outbox (status, next_attempt_at)`,

  `CREATE TABLE IF NOT EXISTS prediction_signals (
     id BIGSERIAL PRIMARY KEY,
     kiosk_id INTEGER NOT NULL REFERENCES kiosks(id),
     signal_type TEXT NOT NULL,
     score REAL,
     fired_at TIMESTAMPTZ NOT NULL,
     details JSONB,
     matched_incident_id INTEGER REFERENCES incidents(id),
     lead_time_sec INTEGER,
     outcome TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS prediction_signals_kiosk_idx ON prediction_signals (kiosk_id, fired_at)`,

  // ---------- phase 2: existing inputs (POS API, log watcher, uploads) on the durable pipeline ----------
  // One mapping per external store/kiosk name pair and source type ('any' applies to every source).
  `CREATE UNIQUE INDEX IF NOT EXISTS source_identity_map_key_idx
     ON source_identity_map (source_type, COALESCE(external_store, ''), COALESCE(external_kiosk, ''))`,
  `CREATE TABLE IF NOT EXISTS source_events (
     id BIGSERIAL PRIMARY KEY,
     event_id UUID NOT NULL UNIQUE,
     source_type TEXT NOT NULL,
     external_store TEXT,
     external_kiosk TEXT,
     kiosk_id INTEGER REFERENCES kiosks(id),
     store_id INTEGER REFERENCES stores(id),
     mapping TEXT NOT NULL,
     delivery TEXT NOT NULL,
     type TEXT NOT NULL,
     severity TEXT,
     message TEXT,
     observed_at TIMESTAMPTZ NOT NULL,
     received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     payload JSONB
   )`,
  `CREATE INDEX IF NOT EXISTS source_events_unmapped_idx ON source_events (external_store, external_kiosk) WHERE mapping = 'unmapped'`,
  `CREATE INDEX IF NOT EXISTS source_events_kiosk_idx ON source_events (kiosk_id, received_at)`,
  `CREATE INDEX IF NOT EXISTS source_events_received_idx ON source_events (received_at)`,

  // ---------- phase 3: guarded self-healing (plan §3, §4, §5) ----------
  `ALTER TABLE kiosks
     ADD COLUMN IF NOT EXISTS maintenance_until TIMESTAMPTZ,
     ADD COLUMN IF NOT EXISTS breaker_open_at TIMESTAMPTZ,
     ADD COLUMN IF NOT EXISTS breaker_reason TEXT,
     ADD COLUMN IF NOT EXISTS last_validation JSONB,
     ADD COLUMN IF NOT EXISTS last_validation_at TIMESTAMPTZ`,

  // One playbook per incident type. Every playbook starts in dry run (plan §6 phase 3).
  `CREATE TABLE IF NOT EXISTS playbooks (
     id SERIAL PRIMARY KEY,
     name TEXT NOT NULL,
     incident_type TEXT NOT NULL UNIQUE,
     scenario TEXT,
     action TEXT NOT NULL,
     params JSONB NOT NULL DEFAULT '{}'::jsonb,
     validation JSONB NOT NULL DEFAULT '{}'::jsonb,
     approval_mode TEXT NOT NULL DEFAULT 'approval',
     requires_payment_lock BOOLEAN NOT NULL DEFAULT TRUE,
     correlation_delay_sec INTEGER NOT NULL DEFAULT 90,
     max_attempts INTEGER NOT NULL DEFAULT 1,
     cooldown_sec INTEGER NOT NULL DEFAULT 600,
     result_timeout_sec INTEGER NOT NULL DEFAULT 120,
     approval_timeout_min INTEGER NOT NULL DEFAULT 15,
     payment_retry_sec INTEGER NOT NULL DEFAULT 120,
     enabled BOOLEAN NOT NULL DEFAULT TRUE,
     dry_run BOOLEAN NOT NULL DEFAULT TRUE,
     updated_by INTEGER REFERENCES users(id),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `INSERT INTO playbooks (name, incident_type, scenario, action, params, validation, approval_mode, requires_payment_lock,
                         correlation_delay_sec, result_timeout_sec)
   VALUES
     ('Restart the kiosk app (crash)', 'app_crash', 'S1', 'restart_app', '{"app": "kiosk-app"}', '{"timeout_sec": 60}', 'auto', TRUE, 90, 120),
     ('Restart the kiosk app (not responding)', 'app_freeze', 'S2', 'restart_app', '{"app": "kiosk-app"}', '{"timeout_sec": 60}', 'approval', TRUE, 90, 120),
     ('Restart the print spooler', 'spooler_stopped', 'S4a', 'restart_spooler', '{}', '{"timeout_sec": 90, "test_receipt": true}', 'auto', TRUE, 30, 180),
     ('Printer fault: store staff', 'printer_fault', 'S4b', 'none', '{}', '{}', 'never', FALSE, 0, 120),
     ('Clear stuck print jobs', 'print_jobs_stuck', 'S4c', 'clear_print_queue', '{}', '{"timeout_sec": 90, "test_receipt": true}', 'approval', TRUE, 30, 180)
   ON CONFLICT (incident_type) DO NOTHING`,

  `CREATE TABLE IF NOT EXISTS recovery_executions (
     id SERIAL PRIMARY KEY,
     kind TEXT NOT NULL DEFAULT 'playbook',
     incident_id INTEGER REFERENCES incidents(id),
     kiosk_id INTEGER NOT NULL REFERENCES kiosks(id),
     store_id INTEGER REFERENCES stores(id),
     playbook_id INTEGER REFERENCES playbooks(id),
     attempt INTEGER,
     status TEXT NOT NULL,
     skip_reason TEXT,
     requested_by TEXT NOT NULL DEFAULT 'system',
     requested_by_user INTEGER REFERENCES users(id),
     approved_by INTEGER REFERENCES users(id),
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     started_at TIMESTAMPTZ,
     finished_at TIMESTAMPTZ,
     payment_wait_started_at TIMESTAMPTZ,
     result TEXT,
     evidence JSONB,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS recovery_executions_incident_idx ON recovery_executions (incident_id)`,
  `CREATE INDEX IF NOT EXISTS recovery_executions_kiosk_idx ON recovery_executions (kiosk_id, created_at)`,

  // One row per signed command (plan §4 recovery_steps): the full trail of what the agent checked.
  `CREATE TABLE IF NOT EXISTS recovery_steps (
     id BIGSERIAL PRIMARY KEY,
     execution_id INTEGER NOT NULL REFERENCES recovery_executions(id),
     kiosk_id INTEGER NOT NULL REFERENCES kiosks(id),
     seq INTEGER NOT NULL DEFAULT 1,
     action TEXT NOT NULL,
     params JSONB NOT NULL DEFAULT '{}'::jsonb,
     status TEXT NOT NULL DEFAULT 'queued',
     not_before TIMESTAMPTZ,
     nonce TEXT UNIQUE,
     issued_at TIMESTAMPTZ,
     expires_at TIMESTAMPTZ,
     payload TEXT,
     signature TEXT,
     sent_at TIMESTAMPTZ,
     claimed_at TIMESTAMPTZ,
     lock_request_id TEXT,
     lock_acquired_at TIMESTAMPTZ,
     lock_released_at TIMESTAMPTZ,
     begin_checked_at TIMESTAMPTZ,
     begin_result TEXT,
     in_flight_at TIMESTAMPTZ,
     go_expires_at TIMESTAMPTZ,
     payment_check JSONB,
     precheck_result JSONB,
     result_deadline TIMESTAMPTZ,
     result TEXT,
     result_received_at TIMESTAMPTZ,
     late BOOLEAN NOT NULL DEFAULT FALSE,
     output JSONB,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS recovery_steps_kiosk_status_idx ON recovery_steps (kiosk_id, status)`,
  // At most one in-flight action per kiosk (plan §3 "When an action is in-flight").
  `CREATE UNIQUE INDEX IF NOT EXISTS recovery_steps_one_in_flight_idx ON recovery_steps (kiosk_id) WHERE status = 'in_flight'`,

  `CREATE TABLE IF NOT EXISTS approvals (
     id SERIAL PRIMARY KEY,
     execution_id INTEGER NOT NULL UNIQUE REFERENCES recovery_executions(id),
     requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     expires_at TIMESTAMPTZ NOT NULL,
     context JSONB,
     decision TEXT,
     decided_by INTEGER REFERENCES users(id),
     decided_at TIMESTAMPTZ,
     reason TEXT
   )`,

  `CREATE TABLE IF NOT EXISTS service_returns (
     id SERIAL PRIMARY KEY,
     kiosk_id INTEGER NOT NULL REFERENCES kiosks(id),
     incident_id INTEGER REFERENCES incidents(id),
     execution_id INTEGER REFERENCES recovery_executions(id),
     released_by TEXT NOT NULL,
     released_by_user INTEGER REFERENCES users(id),
     validation_result JSONB,
     validated_at TIMESTAMPTZ,
     released_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,

  // ---------- phase 4: remote support and the AI incident brief (plan §6 phase 4) ----------
  // What the kiosk app reports about itself: shown in the support view, never acted on.
  `ALTER TABLE kiosks
     ADD COLUMN IF NOT EXISTS screen_state TEXT,
     ADD COLUMN IF NOT EXISTS screen_state_at TIMESTAMPTZ,
     ADD COLUMN IF NOT EXISTS app_version_at TIMESTAMPTZ`,
  // The brief replaces the RCA suggestion; the operator's confirmed outcome feeds later briefs.
  `ALTER TABLE incidents
     ADD COLUMN IF NOT EXISTS brief JSONB,
     ADD COLUMN IF NOT EXISTS brief_status TEXT NOT NULL DEFAULT 'pending',
     ADD COLUMN IF NOT EXISTS brief_requested_at TIMESTAMPTZ,
     ADD COLUMN IF NOT EXISTS confirmed_cause TEXT,
     ADD COLUMN IF NOT EXISTS action_taken TEXT,
     ADD COLUMN IF NOT EXISTS outcome TEXT,
     ADD COLUMN IF NOT EXISTS outcome_by INTEGER REFERENCES users(id),
     ADD COLUMN IF NOT EXISTS outcome_at TIMESTAMPTZ`,
  `CREATE INDEX IF NOT EXISTS incidents_outcome_idx ON incidents (type, outcome_at) WHERE outcome IS NOT NULL`,

  // Approved runbooks, versioned so a brief can cite the exact version it used. Edit by adding a
  // new version; the highest version per incident type is current.
  `CREATE TABLE IF NOT EXISTS runbooks (
     id SERIAL PRIMARY KEY,
     incident_type TEXT NOT NULL,
     version INTEGER NOT NULL,
     scenario TEXT,
     title TEXT NOT NULL,
     summary TEXT NOT NULL,
     confirm JSONB NOT NULL DEFAULT '[]'::jsonb,
     next_check TEXT NOT NULL,
     who_acts TEXT NOT NULL,
     steps JSONB NOT NULL DEFAULT '[]'::jsonb,
     escalate_when JSONB NOT NULL DEFAULT '[]'::jsonb,
     approved_by TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     UNIQUE (incident_type, version)
   )`,
  `INSERT INTO runbooks (incident_type, version, scenario, title, summary, confirm, next_check, who_acts, steps, escalate_when, approved_by)
   VALUES
     ('app_crash', 1, 'S1', 'Kiosk app stopped',
      'The kiosk app process isn''t running, so the kiosk can''t take orders.',
      '["The app''s health check fails and its process isn''t running", "The agent is still online (live heartbeats)"]',
      'Confirm no payment is open, then let the S1 playbook restart the app (it takes the maintenance lock first).',
      'stacklens',
      '["Let the S1 playbook run; it checks the payment source and takes the maintenance lock before restarting", "If the app crashes again within an hour, don''t restart again: read the last log lines before the crash and pass them to the app team", "If several kiosks on the same app version crash, treat it as a release problem"]',
      '["Recovery fails validation", "A second crash within an hour", "The payment state can''t be confirmed"]',
      'POC runbook v1'),
     ('app_freeze', 1, 'S2', 'Kiosk app not responding',
      'The app process is running but its health check doesn''t answer or reports not ready.',
      '["The app process is running", "Its health check times out or reports not ready on consecutive live checks"]',
      'Refresh diagnostics: check the app''s CPU and memory, its screen state and the last log lines, then decide on the S2 restart.',
      'operator',
      '["If CPU or memory is pinned, or the screen state hasn''t changed, approve the S2 restart", "If a payment is open, the restart waits until it closes", "If the app freezes again after a restart, escalate to the app team with the diagnostics"]',
      '["The restart fails validation", "A second freeze within an hour"]',
      'POC runbook v1'),
     ('kiosk_offline', 1, 'S3', 'Kiosk offline',
      'StackLens has had no live heartbeat from the kiosk''s agent for three intervals.',
      '["No live heartbeat for three intervals", "Check whether other kiosks in the same store are offline too"]',
      'If other kiosks in the store are offline too, ask store staff to check the router or internet line; if only this one, ask them to check its power and network cable.',
      'store_staff',
      '["Several kiosks in one store going offline together points to the store network or power, not the kiosks", "One kiosk alone: power, network cable, or the agent stopped", "Nothing can be done remotely until the kiosk reconnects"]',
      '["Offline for more than 15 minutes", "Store staff can''t find a cause"]',
      'POC runbook v1'),
     ('spooler_stopped', 1, 'S4a', 'Print spooler stopped',
      'The print spooler service has stopped, so receipts can''t print.',
      '["The spooler service reports stopped", "The printer itself reports no fault"]',
      'Let the S4a playbook restart the spooler; it prints a test receipt to confirm.',
      'stacklens',
      '["Let the S4a playbook run; it keeps the queue and validates with a test receipt", "If the spooler stops again, escalate: it may be a driver problem"]',
      '["The test receipt doesn''t complete", "The spooler stops again within an hour"]',
      'POC runbook v1'),
     ('printer_fault', 1, 'S4b', 'Printer fault',
      'The printer reports a physical fault such as no paper, an open cover or offline.',
      '["The printer state names a physical fault", "The spooler is running"]',
      'Ask store staff to check the printer: paper, cover and cable. Don''t restart anything.',
      'store_staff',
      '["Tell store staff which fault the printer reports", "If staff find nothing wrong, send a technician"]',
      '["The fault is still there 15 minutes after store staff checked"]',
      'POC runbook v1'),
     ('print_jobs_stuck', 1, 'S4c', 'Print jobs stuck',
      'Print jobs are waiting in the queue while the spooler runs.',
      '["Jobs have waited longer than the threshold", "The spooler is running"]',
      'Look at the job list and check the printer state; approve clearing the queue only if the jobs are stale.',
      'operator',
      '["Clearing the queue loses those receipts, so check the job list first", "If the printer reports a fault, treat it as S4b instead"]',
      '["Jobs back up again after clearing"]',
      'POC runbook v1'),
     ('resource_high', 1, 'S5', 'Resource use high',
      'CPU, memory or disk use has stayed above its threshold.',
      '["The metric stayed above the threshold for the configured duration"]',
      'Refresh diagnostics to see which process uses the resource; no action is taken automatically.',
      'operator',
      '["A memory figure that only grows suggests a leak in the app", "Disk nearly full: check log and receipt folders", "Watch for an app crash or freeze that follows"]',
      '["The kiosk app crashes or freezes", "Disk use above 95%"]',
      'POC runbook v1'),
     ('app_error', 1, NULL, 'Kiosk app error',
      'The kiosk app wrote error lines to its log.',
      '["Error lines in the app''s log", "Whether the app is still ready"]',
      'Read the error lines; if they repeat or the app stops being ready, pass them to the app team.',
      'operator',
      '["A single error with the app still ready usually needs no action", "Repeated errors on several kiosks on one version point to the release"]',
      '["The app stops being ready", "The same error on several kiosks"]',
      'POC runbook v1'),
     ('kiosk_out_of_service', 1, NULL, 'Kiosk held out of service',
      'A StackLens maintenance lock is or may still be held, so the kiosk refuses payments.',
      '["The kiosk''s lock state is held or unknown"]',
      'Check the agent''s latest validation; when it passes, use Return to service.',
      'operator',
      '["Return to service needs a passing validation less than 60 seconds old", "If validation keeps failing, treat the underlying fault first"]',
      '["Validation keeps failing", "The lock state stays unknown"]',
      'POC runbook v1')
   ON CONFLICT (incident_type, version) DO NOTHING`,

  // ---------- phase 4: hardening (plan §6 phase 4) ----------
  // Device key rotation: a new key is provisional (revoked_at in the future) until the agent confirms it.
  `ALTER TABLE device_credentials ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ`,
  `UPDATE device_credentials SET confirmed_at = created_at WHERE confirmed_at IS NULL AND revoked_at IS NULL`,
  `ALTER TABLE kiosks
     ADD COLUMN IF NOT EXISTS rotate_key_requested BOOLEAN NOT NULL DEFAULT FALSE,
     ADD COLUMN IF NOT EXISTS device_key_rotated_at TIMESTAMPTZ,
     ADD COLUMN IF NOT EXISTS command_key_fp TEXT,
     ADD COLUMN IF NOT EXISTS command_key_seen_at TIMESTAMPTZ`,

  // ---------- phase 4: brief feedback for the rules-vs-AI comparison (T27) ----------
  `CREATE TABLE IF NOT EXISTS brief_feedback (
     id SERIAL PRIMARY KEY,
     incident_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
     brief_source TEXT NOT NULL,
     brief_arm TEXT,
     brief_generated_at TIMESTAMPTZ,
     rating TEXT NOT NULL,
     comment TEXT,
     user_id INTEGER REFERENCES users(id),
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS brief_feedback_incident_idx ON brief_feedback (incident_id)`,

  // ---------- phase 5a: AI investigator (plan §6 phase 5) ----------
  `CREATE TABLE IF NOT EXISTS investigations (
     id SERIAL PRIMARY KEY,
     incident_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
     kiosk_id INTEGER REFERENCES kiosks(id) ON DELETE SET NULL,
     store_id INTEGER REFERENCES stores(id) ON DELETE SET NULL,
     trigger TEXT NOT NULL,
     requested_by INTEGER REFERENCES users(id),
     status TEXT NOT NULL DEFAULT 'queued',
     model TEXT,
     findings JSONB,
     classification TEXT,
     stop_reason TEXT,
     error TEXT,
     tool_calls INTEGER NOT NULL DEFAULT 0,
     input_tokens INTEGER NOT NULL DEFAULT 0,
     output_tokens INTEGER NOT NULL DEFAULT 0,
     cache_read_tokens INTEGER NOT NULL DEFAULT 0,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     started_at TIMESTAMPTZ,
     finished_at TIMESTAMPTZ
   )`,
  `CREATE INDEX IF NOT EXISTS investigations_incident_idx ON investigations (incident_id, id)`,
  `CREATE INDEX IF NOT EXISTS investigations_kiosk_idx ON investigations (kiosk_id, created_at)`,
  // Every tool call: what was asked, a hash and a redacted, size-capped copy of what came back.
  `CREATE TABLE IF NOT EXISTS investigation_steps (
     id BIGSERIAL PRIMARY KEY,
     investigation_id INTEGER NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
     seq INTEGER NOT NULL,
     tool TEXT NOT NULL,
     input JSONB,
     ok BOOLEAN NOT NULL,
     result JSONB,
     result_sha256 TEXT,
     result_bytes INTEGER,
     duration_ms INTEGER,
     at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     UNIQUE (investigation_id, seq)
   )`,
  // Switches an admin can flip at runtime (the investigator's kill switch).
  `CREATE TABLE IF NOT EXISTS feature_switches (
     name TEXT PRIMARY KEY,
     enabled BOOLEAN NOT NULL,
     updated_by INTEGER REFERENCES users(id),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,

  // ---------- phase 4d: remote desktop (plan §6 phase 4d, D10) ----------
  // Authenticator (TOTP) secrets for the step-up check before a remote session. A code works once.
  `CREATE TABLE IF NOT EXISTS user_mfa (
     user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
     secret TEXT NOT NULL,
     confirmed_at TIMESTAMPTZ,
     last_counter BIGINT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  // One row per remote desktop session: who, why, each step, and how it ended.
  `CREATE TABLE IF NOT EXISTS remote_sessions (
     id SERIAL PRIMARY KEY,
     kiosk_id INTEGER NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE,
     incident_id INTEGER REFERENCES incidents(id) ON DELETE SET NULL,
     store_id INTEGER,
     requested_by INTEGER REFERENCES users(id),
     reason TEXT NOT NULL,
     protocol TEXT NOT NULL DEFAULT 'vnc',
     max_minutes INTEGER NOT NULL,
     status TEXT NOT NULL DEFAULT 'requested', -- requested | locking | connecting | active | ending | ended | refused | failed
     execution_id INTEGER,
     mfa_checked_at TIMESTAMPTZ NOT NULL,
     viewer_token_sha256 TEXT NOT NULL,
     viewer_token_used_at TIMESTAMPTZ,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     begin_at TIMESTAMPTZ,
     agent_connected_at TIMESTAMPTZ,
     viewer_connected_at TIMESTAMPTZ,
     ends_at TIMESTAMPTZ,
     ended_at TIMESTAMPTZ,
     ended_by INTEGER REFERENCES users(id),
     end_reason TEXT,
     bytes_to_viewer BIGINT NOT NULL DEFAULT 0,
     bytes_from_viewer BIGINT NOT NULL DEFAULT 0,
     result JSONB
   )`,
  `CREATE INDEX IF NOT EXISTS remote_sessions_kiosk_idx ON remote_sessions (kiosk_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS remote_sessions_incident_idx ON remote_sessions (incident_id)`,

  // ---------- phase 5b: the investigator proposes, a person approves (plan §6 phase 5, D11) ----------
  // Which incident types the investigator may propose kiosk actions for. Off for every type until an
  // admin switches it on (Playbooks page); switching on before the D11 gate is met is recorded.
  `CREATE TABLE IF NOT EXISTS investigator_types (
     incident_type TEXT PRIMARY KEY,
     propose BOOLEAN NOT NULL DEFAULT FALSE,
     gate_met_at_switch BOOLEAN,
     override_reason TEXT,
     updated_by INTEGER REFERENCES users(id),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  // A proposal runs as its own kind of recovery execution ('proposal'), through the playbook whose
  // action and detection check fit; check_type is the detection check the server and agent re-run.
  `ALTER TABLE recovery_executions ADD COLUMN IF NOT EXISTS check_type TEXT`,
  // One row per finished investigation that named a next action: what it proposed, and what happened.
  `CREATE TABLE IF NOT EXISTS investigation_proposals (
     id SERIAL PRIMARY KEY,
     investigation_id INTEGER NOT NULL UNIQUE REFERENCES investigations(id) ON DELETE CASCADE,
     incident_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
     kiosk_id INTEGER REFERENCES kiosks(id) ON DELETE SET NULL,
     incident_type TEXT NOT NULL,
     action TEXT NOT NULL,                 -- restart_app | restart_spooler | clear_print_queue | store_staff_check | technician | none
     reason TEXT,
     steps JSONB NOT NULL DEFAULT '[]'::jsonb,
     status TEXT NOT NULL,                 -- none | advice | off | blocked | dry_run | approval_requested
     block_reason TEXT,
     check_type TEXT,
     playbook_id INTEGER REFERENCES playbooks(id),
     execution_id INTEGER REFERENCES recovery_executions(id),
     decision TEXT,                        -- advice only: accepted | declined
     decided_by INTEGER REFERENCES users(id),
     decided_at TIMESTAMPTZ,
     decision_reason TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS investigation_proposals_incident_idx ON investigation_proposals (incident_id)`,
  `CREATE INDEX IF NOT EXISTS investigation_proposals_type_idx ON investigation_proposals (incident_type, created_at)`,

  // ---------- phase 4: S5 per-device baselines (plan §6 phase 4) ----------
  // Each kiosk's normal CPU and memory, from its own live samples; recomputed every 10 minutes.
  `CREATE TABLE IF NOT EXISTS kiosk_baselines (
     kiosk_id INTEGER NOT NULL REFERENCES kiosks(id) ON DELETE CASCADE, -- derived data: goes with the kiosk
     metric TEXT NOT NULL,
     mean DOUBLE PRECISION NOT NULL,
     sd DOUBLE PRECISION NOT NULL,
     n INTEGER NOT NULL,
     first_at TIMESTAMPTZ,
     last_at TIMESTAMPTZ,
     warm BOOLEAN NOT NULL DEFAULT FALSE,
     computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     PRIMARY KEY (kiosk_id, metric)
   )`,
  `INSERT INTO runbooks (incident_type, version, scenario, title, summary, confirm, next_check, who_acts, steps, escalate_when, approved_by)
   VALUES ('resource_unusual', 1, 'S5', 'Resource use unusual for this kiosk',
      'CPU or memory has stayed well above this kiosk''s own normal level, though below the fixed S5 limits.',
      '["The kiosk''s baseline is warm (at least 24 h of data)", "The metric stayed above the unusual level for the configured duration"]',
      'Check which process the agent names as the top user, and whether memory keeps climbing; nothing is done automatically.',
      'operator',
      '["The top process in the alert is the likely cause", "Memory that keeps climbing usually ends in an app crash: plan a restart in a quiet period", "A new app version can change the normal level; the baseline catches up within days"]',
      '["The metric reaches the fixed S5 limits", "The kiosk app crashes or freezes"]',
      'POC runbook v1')
   ON CONFLICT (incident_type, version) DO NOTHING`,

  // ---------- phase 6a: knowledge from equipment manuals (plan §6 phase 6, D13) ----------
  // One row per imported document version. Re-importing a document under the same short name adds a
  // new version and switches the old one off; old versions stay for the audit trail.
  `CREATE TABLE IF NOT EXISTS knowledge_sources (
     id SERIAL PRIMARY KEY,
     kind TEXT NOT NULL DEFAULT 'manual',          -- manual | tickets (phase 6b)
     doc_ref TEXT NOT NULL,                        -- short name used in citations, e.g. SK20
     title TEXT NOT NULL,
     version_label TEXT,
     version INTEGER NOT NULL DEFAULT 1,
     file_name TEXT,
     file_type TEXT,
     sha256 TEXT NOT NULL,
     device_models TEXT[] NOT NULL DEFAULT '{}',
     trust TEXT NOT NULL DEFAULT 'manual',         -- manual > runbook > ticket
     active BOOLEAN NOT NULL DEFAULT TRUE,
     passage_count INTEGER NOT NULL DEFAULT 0,
     raw_text TEXT NOT NULL,
     uploaded_by INTEGER REFERENCES users(id),
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     deactivated_at TIMESTAMPTZ,
     UNIQUE (doc_ref, version)
   )`,
  // One row per passage: a manual section with its path, number and the codes and models it names.
  `CREATE TABLE IF NOT EXISTS knowledge_chunks (
     id SERIAL PRIMARY KEY,
     source_id INTEGER NOT NULL REFERENCES knowledge_sources(id) ON DELETE CASCADE,
     seq INTEGER NOT NULL,
     section_num TEXT,
     heading TEXT NOT NULL,
     section_path TEXT NOT NULL,
     text TEXT NOT NULL,
     search_text TEXT NOT NULL,
     error_codes TEXT[] NOT NULL DEFAULT '{}',
     device_models TEXT[] NOT NULL DEFAULT '{}',
     words INTEGER NOT NULL,
     UNIQUE (source_id, seq)
   )`,
  `CREATE INDEX IF NOT EXISTS knowledge_chunks_fts_idx ON knowledge_chunks USING GIN (to_tsvector('english', search_text))`,
  `CREATE INDEX IF NOT EXISTS knowledge_chunks_codes_idx ON knowledge_chunks USING GIN (error_codes)`,

  // ---------- phase 6b: past service tickets (plan §6 phase 6) ----------
  // One row per imported ticket, redacted before it's stored: no names, phone numbers, email
  // addresses or card numbers. Each ticket is also one passage in knowledge_chunks, so the same
  // search finds it; this row keeps the structured fields and whether the fix worked.
  `CREATE TABLE IF NOT EXISTS ticket_records (
     id SERIAL PRIMARY KEY,
     source_id INTEGER NOT NULL REFERENCES knowledge_sources(id) ON DELETE CASCADE,
     chunk_id INTEGER REFERENCES knowledge_chunks(id) ON DELETE SET NULL,
     ticket_key TEXT NOT NULL,
     title TEXT NOT NULL,
     status TEXT,
     resolution TEXT,
     outcome TEXT NOT NULL,                        -- fixed | wont_fix | duplicate | cannot_reproduce | open | other
     confirmed_fix BOOLEAN NOT NULL DEFAULT FALSE,
     reopened BOOLEAN NOT NULL DEFAULT FALSE,
     opened_at TIMESTAMPTZ,
     resolved_at TIMESTAMPTZ,
     store_number TEXT,
     kiosk_number TEXT,
     component TEXT,
     device TEXT,
     app_version TEXT,
     firmware TEXT,
     error_codes TEXT[] NOT NULL DEFAULT '{}',
     symptom TEXT,
     cause TEXT,
     fix TEXT,
     notes TEXT,
     summary_source TEXT NOT NULL DEFAULT 'columns', -- columns | claude | comments
     redactions INTEGER NOT NULL DEFAULT 0,
     UNIQUE (source_id, ticket_key)
   )`,
  `CREATE INDEX IF NOT EXISTS ticket_records_chunk_idx ON ticket_records (chunk_id)`,
  `ALTER TABLE knowledge_sources ADD COLUMN IF NOT EXISTS details JSONB`,

  // ---------- phase 6c: close-out and runbook drafts, approved by a person (plan §6 phase 6) ----------
  // A proposed confirmed cause, action and outcome for an incident. The operator edits it in the
  // outcome form; approving records how much it changed (the 6c measure).
  `CREATE TABLE IF NOT EXISTS closeout_drafts (
     id SERIAL PRIMARY KEY,
     incident_id INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
     status TEXT NOT NULL DEFAULT 'draft',          -- draft | approved | superseded
     source TEXT NOT NULL,                          -- rules | claude
     model TEXT,
     draft JSONB NOT NULL,
     evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
     dropped JSONB NOT NULL DEFAULT '[]'::jsonb,
     error TEXT,
     created_by INTEGER REFERENCES users(id),
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     decided_by INTEGER REFERENCES users(id),
     decided_at TIMESTAMPTZ,
     similarity DOUBLE PRECISION,
     edit_class TEXT,                               -- unchanged | small | large
     edits JSONB
   )`,
  `CREATE INDEX IF NOT EXISTS closeout_drafts_incident_idx ON closeout_drafts (incident_id, id)`,
  // A proposed next version of a runbook. Nothing reads it until an admin approves it, which adds
  // a new row to runbooks; approval is refused if the runbook changed since the draft was made.
  `CREATE TABLE IF NOT EXISTS runbook_drafts (
     id SERIAL PRIMARY KEY,
     incident_type TEXT NOT NULL,
     base_version INTEGER,
     status TEXT NOT NULL DEFAULT 'draft',          -- draft | approved | rejected | superseded
     source TEXT NOT NULL,
     model TEXT,
     draft JSONB NOT NULL,
     evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
     dropped JSONB NOT NULL DEFAULT '[]'::jsonb,
     warnings JSONB NOT NULL DEFAULT '[]'::jsonb,
     error TEXT,
     created_by INTEGER REFERENCES users(id),
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     decided_by INTEGER REFERENCES users(id),
     decided_at TIMESTAMPTZ,
     approved_version INTEGER,
     reject_reason TEXT,
     similarity DOUBLE PRECISION,
     edit_class TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS runbook_drafts_type_idx ON runbook_drafts (incident_type, id)`,

  // ---------- phase 6d: meaning-based search (plan §6 phase 6) ----------
  // One embedding per passage, from the model named alongside it; compared in the API (no pgvector).
  `ALTER TABLE knowledge_chunks ADD COLUMN IF NOT EXISTS embedding REAL[], ADD COLUMN IF NOT EXISTS embedding_model TEXT`,
];

export async function ensureKioskSchema(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const statement of KIOSK_SCHEMA_STATEMENTS) {
      await client.query(statement);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
