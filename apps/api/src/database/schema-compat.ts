import { pool } from "./db.js";

const COMPATIBILITY_STATEMENTS = [
  `
    CREATE TABLE IF NOT EXISTS jira_integration_config (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      jira_host TEXT,
      jira_project_key TEXT,
      jira_user_email TEXT,
      jira_api_token TEXT,
      is_active BOOLEAN DEFAULT TRUE,
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `,
  `
    ALTER TABLE IF EXISTS jira_integration_config
      ADD COLUMN IF NOT EXISTS jira_host TEXT,
      ADD COLUMN IF NOT EXISTS jira_project_key TEXT,
      ADD COLUMN IF NOT EXISTS jira_user_email TEXT,
      ADD COLUMN IF NOT EXISTS jira_api_token TEXT,
      ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW()
  `,
  `
    CREATE TABLE IF NOT EXISTS confluence_integration_config (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      confluence_host TEXT NOT NULL,
      confluence_space_key TEXT NOT NULL,
      confluence_user_email TEXT NOT NULL,
      confluence_api_token TEXT NOT NULL,
      is_active BOOLEAN DEFAULT TRUE,
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `,
  `
    ALTER TABLE IF EXISTS confluence_integration_config
      ADD COLUMN IF NOT EXISTS confluence_host TEXT,
      ADD COLUMN IF NOT EXISTS confluence_space_key TEXT,
      ADD COLUMN IF NOT EXISTS confluence_user_email TEXT,
      ADD COLUMN IF NOT EXISTS confluence_api_token TEXT,
      ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW()
  `,
  `
    CREATE TABLE IF NOT EXISTS slack_integration_config (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      slack_webhook_url TEXT,
      slack_bot_token TEXT,
      slack_workspace_id TEXT,
      default_channel TEXT,
      is_active BOOLEAN DEFAULT TRUE,
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `,
  `
    ALTER TABLE IF EXISTS slack_integration_config
      ADD COLUMN IF NOT EXISTS slack_webhook_url TEXT,
      ADD COLUMN IF NOT EXISTS slack_bot_token TEXT,
      ADD COLUMN IF NOT EXISTS slack_workspace_id TEXT,
      ADD COLUMN IF NOT EXISTS default_channel TEXT,
      ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW()
  `,
  `
    CREATE TABLE IF NOT EXISTS pagerduty_integration_config (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      routing_key TEXT NOT NULL,
      integration_key TEXT,
      rest_api_key TEXT,
      region TEXT DEFAULT 'US',
      is_active BOOLEAN DEFAULT TRUE,
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `,
  `
    ALTER TABLE IF EXISTS pagerduty_integration_config
      ADD COLUMN IF NOT EXISTS routing_key TEXT,
      ADD COLUMN IF NOT EXISTS integration_key TEXT,
      ADD COLUMN IF NOT EXISTS rest_api_key TEXT,
      ADD COLUMN IF NOT EXISTS region TEXT DEFAULT 'US',
      ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW()
  `,
  `
    CREATE TABLE IF NOT EXISTS external_sync_log (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id),
      source TEXT NOT NULL,
      status TEXT NOT NULL,
      records_fetched INTEGER DEFAULT 0,
      pairs_extracted INTEGER DEFAULT 0,
      pairs_saved INTEGER DEFAULT 0,
      vector_indexed BOOLEAN DEFAULT FALSE,
      error_message TEXT,
      metadata JSONB,
      started_at TIMESTAMP DEFAULT NOW(),
      completed_at TIMESTAMP
    )
  `,
  `
    ALTER TABLE IF EXISTS external_sync_log
      ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS source TEXT,
      ADD COLUMN IF NOT EXISTS status TEXT,
      ADD COLUMN IF NOT EXISTS records_fetched INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS pairs_extracted INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS pairs_saved INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS vector_indexed BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS error_message TEXT,
      ADD COLUMN IF NOT EXISTS metadata JSONB,
      ADD COLUMN IF NOT EXISTS started_at TIMESTAMP DEFAULT NOW(),
      ADD COLUMN IF NOT EXISTS completed_at TIMESTAMP
  `,
  `
    CREATE TABLE IF NOT EXISTS ai_response_evaluations (
      id SERIAL PRIMARY KEY,
      request_id TEXT NOT NULL UNIQUE,
      error_id INTEGER REFERENCES error_logs(id),
      response_type TEXT NOT NULL DEFAULT 'suggestion',
      source_used TEXT NOT NULL,
      input_hash TEXT NOT NULL,
      input_text TEXT,
      response_json JSONB NOT NULL,
      matched_reference_ids JSONB,
      reference_text TEXT,
      retrieval_similarity REAL,
      confidence REAL,
      latency_ms INTEGER,
      token_precision REAL,
      token_recall REAL,
      token_f1 REAL,
      label_precision REAL,
      label_recall REAL,
      label_f1 REAL,
      semantic_similarity REAL,
      evaluation_status TEXT NOT NULL DEFAULT 'pending_feedback',
      feedback_id INTEGER REFERENCES suggestion_feedback(id),
      metadata JSONB,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `,
  `
    ALTER TABLE IF EXISTS ai_response_evaluations
      ADD COLUMN IF NOT EXISTS request_id TEXT,
      ADD COLUMN IF NOT EXISTS error_id INTEGER REFERENCES error_logs(id),
      ADD COLUMN IF NOT EXISTS response_type TEXT DEFAULT 'suggestion',
      ADD COLUMN IF NOT EXISTS source_used TEXT,
      ADD COLUMN IF NOT EXISTS input_hash TEXT,
      ADD COLUMN IF NOT EXISTS input_text TEXT,
      ADD COLUMN IF NOT EXISTS response_json JSONB,
      ADD COLUMN IF NOT EXISTS matched_reference_ids JSONB,
      ADD COLUMN IF NOT EXISTS reference_text TEXT,
      ADD COLUMN IF NOT EXISTS retrieval_similarity REAL,
      ADD COLUMN IF NOT EXISTS confidence REAL,
      ADD COLUMN IF NOT EXISTS latency_ms INTEGER,
      ADD COLUMN IF NOT EXISTS token_precision REAL,
      ADD COLUMN IF NOT EXISTS token_recall REAL,
      ADD COLUMN IF NOT EXISTS token_f1 REAL,
      ADD COLUMN IF NOT EXISTS label_precision REAL,
      ADD COLUMN IF NOT EXISTS label_recall REAL,
      ADD COLUMN IF NOT EXISTS label_f1 REAL,
      ADD COLUMN IF NOT EXISTS semantic_similarity REAL,
      ADD COLUMN IF NOT EXISTS evaluation_status TEXT DEFAULT 'pending_feedback',
      ADD COLUMN IF NOT EXISTS feedback_id INTEGER REFERENCES suggestion_feedback(id),
      ADD COLUMN IF NOT EXISTS metadata JSONB,
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW(),
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW()
  `,
  `
    CREATE TABLE IF NOT EXISTS jira_tickets (
      id SERIAL PRIMARY KEY,
      ticket_key TEXT NOT NULL UNIQUE,
      jira_id TEXT UNIQUE,
      error_log_id INTEGER,
      automation_id INTEGER,
      title TEXT NOT NULL,
      description TEXT,
      severity TEXT NOT NULL,
      jira_severity TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      created_by INTEGER REFERENCES users(id),
      detected_at TIMESTAMP NOT NULL,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `,
  `
    ALTER TABLE IF EXISTS jira_tickets
      ADD COLUMN IF NOT EXISTS jira_id TEXT,
      ADD COLUMN IF NOT EXISTS error_log_id INTEGER,
      ADD COLUMN IF NOT EXISTS automation_id INTEGER,
      ADD COLUMN IF NOT EXISTS jira_severity TEXT,
      ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id),
      ADD COLUMN IF NOT EXISTS detected_at TIMESTAMP,
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW(),
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW()
  `,
  `
    CREATE TABLE IF NOT EXISTS ingest_sources (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL DEFAULT 'generic',
      token_hash TEXT NOT NULL UNIQUE,
      token_prefix TEXT NOT NULL,
      min_level TEXT NOT NULL DEFAULT 'error',
      log_file_id INTEGER REFERENCES log_files(id),
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ,
      events_received BIGINT NOT NULL DEFAULT 0,
      errors_stored BIGINT NOT NULL DEFAULT 0,
      last_error TEXT
    )
  `,
  // Retention for errors received through /api/ingest/logs: days to keep (0 = keep forever).
  `ALTER TABLE ingest_sources ADD COLUMN IF NOT EXISTS retention_days INTEGER NOT NULL DEFAULT 30`,
  `ALTER TABLE ingest_sources ADD COLUMN IF NOT EXISTS errors_expired BIGINT NOT NULL DEFAULT 0`,
  `ALTER TABLE ingest_sources ADD COLUMN IF NOT EXISTS last_cleanup_at TIMESTAMPTZ`,
  // Errors from log sources that keep recurring are counted on one row instead of being saved again.
  `ALTER TABLE error_logs ADD COLUMN IF NOT EXISTS occurrences INTEGER NOT NULL DEFAULT 1`,
  `ALTER TABLE error_logs ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMP`,
  `ALTER TABLE error_logs ADD COLUMN IF NOT EXISTS fingerprint TEXT`,
  // The service / container a log-source error came from, for filtering. Fingerprints start with it.
  `ALTER TABLE error_logs ADD COLUMN IF NOT EXISTS service TEXT`,
  `UPDATE error_logs SET service = NULLIF(split_part(fingerprint, '|', 1), '')
     WHERE service IS NULL AND fingerprint IS NOT NULL AND split_part(fingerprint, '|', 1) <> ''`,
  `CREATE INDEX IF NOT EXISTS idx_error_logs_service ON error_logs (service) WHERE service IS NOT NULL`,
  // Auto-heal: runners near the workloads, runbooks that map errors to allowed actions, and the actions taken.
  `
    CREATE TABLE IF NOT EXISTS heal_runners (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      token_hash TEXT NOT NULL UNIQUE,
      token_prefix TEXT NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ
    )
  `,
  `
    CREATE TABLE IF NOT EXISTS heal_runbooks (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      match_text TEXT NOT NULL,
      match_service TEXT,
      action TEXT NOT NULL,
      target TEXT NOT NULL,
      path TEXT,
      runner_id INTEGER REFERENCES heal_runners(id) ON DELETE SET NULL,
      max_per_hour INTEGER NOT NULL DEFAULT 3,
      cooldown_minutes INTEGER NOT NULL DEFAULT 10,
      verify_minutes INTEGER NOT NULL DEFAULT 2,
      created_by INTEGER REFERENCES users(id),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `,
  `
    CREATE TABLE IF NOT EXISTS heal_actions (
      id SERIAL PRIMARY KEY,
      runbook_id INTEGER REFERENCES heal_runbooks(id) ON DELETE SET NULL,
      runbook_name TEXT NOT NULL,
      error_log_id INTEGER REFERENCES error_logs(id) ON DELETE SET NULL,
      runner_id INTEGER REFERENCES heal_runners(id) ON DELETE SET NULL,
      action TEXT NOT NULL,
      target TEXT NOT NULL,
      path TEXT,
      status TEXT NOT NULL DEFAULT 'proposed',
      proposed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      decided_by INTEGER REFERENCES users(id),
      decided_at TIMESTAMPTZ,
      started_at TIMESTAMPTZ,
      finished_at TIMESTAMPTZ,
      verify_after TIMESTAMPTZ,
      verified_at TIMESTAMPTZ,
      result TEXT
    )
  `,
  `CREATE INDEX IF NOT EXISTS heal_actions_status_idx ON heal_actions (status)`,
  `CREATE INDEX IF NOT EXISTS heal_actions_error_idx ON heal_actions (error_log_id)`,
  // Incidents: serious errors from log sources that happen close together, across services, grouped so
  // the first failure and its knock-on effects can be seen (and analysed) as one problem.
  `
    CREATE TABLE IF NOT EXISTS log_incidents (
      id SERIAL PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'ongoing',
      started_at TIMESTAMPTZ NOT NULL,
      last_seen_at TIMESTAMPTZ NOT NULL,
      last_joined_at TIMESTAMPTZ NOT NULL,
      ended_at TIMESTAMPTZ,
      ai_summary TEXT,
      summarized_at TIMESTAMPTZ,
      summarized_members INTEGER NOT NULL DEFAULT 0,
      resolved_at TIMESTAMPTZ,
      resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      resolution_note TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `,
  `CREATE INDEX IF NOT EXISTS log_incidents_status_idx ON log_incidents (status, last_seen_at DESC)`,
  // Slack alerts: when the incident was first announced, how many errors it had then, and the last update.
  `ALTER TABLE log_incidents ADD COLUMN IF NOT EXISTS alerted_at TIMESTAMPTZ`,
  `ALTER TABLE log_incidents ADD COLUMN IF NOT EXISTS alerted_members INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE log_incidents ADD COLUMN IF NOT EXISTS last_alert_at TIMESTAMPTZ`,
  `ALTER TABLE log_incidents ADD COLUMN IF NOT EXISTS end_alerted BOOLEAN NOT NULL DEFAULT FALSE`,
  `
    CREATE TABLE IF NOT EXISTS log_incident_errors (
      incident_id INTEGER NOT NULL REFERENCES log_incidents(id) ON DELETE CASCADE,
      error_log_id INTEGER NOT NULL REFERENCES error_logs(id) ON DELETE CASCADE,
      first_seen_at TIMESTAMPTZ NOT NULL,
      last_seen_at TIMESTAMPTZ NOT NULL,
      occurrences INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (incident_id, error_log_id)
    )
  `,
  `CREATE INDEX IF NOT EXISTS log_incident_errors_error_idx ON log_incident_errors (error_log_id)`,
  // Auto-heal master switch: one row. Off = no new proposals, no approvals, nothing handed to runners.
  `
    CREATE TABLE IF NOT EXISTS heal_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      updated_by INTEGER REFERENCES users(id),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `,
  `INSERT INTO heal_settings (id, enabled) VALUES (1, TRUE) ON CONFLICT (id) DO NOTHING`,
];

export async function ensureIntegrationSchemaCompatibility(): Promise<void> {
  for (const statement of COMPATIBILITY_STATEMENTS) {
    await pool.query(statement);
  }

  await pool.query(`
    UPDATE jira_tickets
    SET detected_at = COALESCE(detected_at, created_at, NOW())
    WHERE detected_at IS NULL
  `);

  console.log("✅ Integration schema compatibility ensured");
}
