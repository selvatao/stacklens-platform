# Kiosk Self-Healing POC — Implementation Plan

Draft v0.19 · 8 Dec 2026 · Covers BRD section 16, "POC 1 – Kiosk Self-Healing". The end-to-end flow with diagrams is in [kiosk-self-healing-solution.md](kiosk-self-healing-solution.md). Earlier versions of this plan, with their change notes and review input, are in Git history.

This plan holds only what the POC needs. Features built beyond it (remote desktop, the AI investigator, the knowledge base) are summarised in [Appendix A](#appendix-a-built-beyond-the-poc); all of them are off by default and none is needed for the POC run or its exit criteria.

---

## 1. POC goal

On **three test kiosks in one test store**, demonstrate end-to-end:

> register → monitor → detect → diagnose → decide (policy) → re-check on device → recover → validate → alert/escalate → audit

### Rollout in two stages (proposed decision D1)

| Stage | What runs |
|---|---|
| **A: Alert-only** | Agents, intake, heartbeats, detection, incidents, alerts and the incident brief. **No recovery actions.** Early-warning signals are only recorded, so their accuracy can be measured. |
| **B: Guarded actions** | Recovery is built first and tested under QA supervision only; it stays **disabled** on the kiosks otherwise, and the policy records what it *would* do (dry run). Recovery is enabled for the POC run only after the **Stage B enable gate** (§6) proves the payment safeguard **against the mock payment service** (§7, decision D8), plus stale-event handling, late results, lock recovery and the store-hold race. Then S1 and S4a recover automatically behind all guards; everything else stays alert-only or needs an operator's approval. |

### Scenarios (BRD §16)

| # | Scenario | Detection | Recovery | Validation | Mode in the POC |
|---|---|---|---|---|---|
| S1 | Application crash | Kiosk app process missing on consecutive live checks | Restart the registered kiosk app or service | Process running and the app reports ready | **Auto** in stage B. Correlation delay, maintenance lock, payment verified from an independent source, one attempt |
| S2 | Application freeze | App health check times out, or window "not responding", for N seconds | Kill and restart the app | App reports ready | **Approval.** Approval doesn't replace the safeguards: the lock and independent payment check still apply |
| S3 | Network disconnection | Server sees missed heartbeats; agent can't reach gateway / DNS / StackLens | None (D2) | Gateway, DNS and StackLens reachable; buffered events uploaded | **Alert-only** (offline detection and escalation) |
| S4a | Print spooler failure | Spooler service stopped or hung, confirmed on consecutive live checks | Restart the spooler; **don't** clear the queue | A controlled test receipt prints and its job completes | **Auto** in stage B, behind the same guards as S1 |
| S4b | Physical printer fault | Paper out, cover open, jam, printer offline or disconnected | None; store staff must act | n/a | **Alert-only** to store staff |
| S4c | Stuck print jobs (spooler running) | Jobs failing or not progressing | Clear the stuck jobs; may discard pending receipts | Test receipt prints | **Approval.** The operator sees the job list first; clearing is never automatic |
| S5 | CPU / memory anomaly | Sustained high CPU or memory against the device's own baseline; identify top process | None in the POC | n/a | **Alert-only.** Early-warning signals recorded and measured (D5); no action before a failure |

Plus the cross-cutting items: device registration, continuous health monitoring, post-recovery validation, proactive alerts, a central dashboard and incident history.

---

## 2. Where the POC stands (8 Dec 2026)

**Built and tested on a dev Mac** with the real agent, the reference kiosk app, the mock payment service and the fault kit: phases 1 to 4 (§6). Every playbook ships in dry run. The repository is public, so nothing secret, customer-specific or payment-related may be committed.

**Still to do for the POC:**

| Item | Needs | Section |
|---|---|---|
| The POC run: three kiosks, at least 10 injections per scenario per kiosk, then the validation report | The POC kiosks (Q2, Q3) | §6 phase 4, §7 |
| Stage A gate: T18a and T18b against a real PagerDuty (and Slack and Jira if used); security review of enrolment, auth and intake | A PagerDuty service; a reviewer | §6 |
| Stage B gate: T22 and S4a on a real kiosk with a printer; security review of signing, `begin`, the lock and Return to service | A Windows or Linux kiosk with a receipt printer (Q5) | §6 |
| The restart method for the POC kiosks' launch mode (`service` or `kill`; only `process` has been exercised) | Q3 | §3, §6 phase 3 |
| Manual MTTR baseline | Q4 | §8 |
| T27: the brief compared with the dashboard and runbook alone, with real operators | Operators; Q13 if the Claude brief is used | §6 phase 4 |
| A first run of the Claude brief against the real API | `ANTHROPIC_API_KEY`; Q13 | §6 phase 4 |

**Known issues to handle before anyone outside the team sees the system:**
- An NVIDIA API key that used to be hard-coded is removed from the code but is still in Git history. It must be revoked with the provider.
- With `ANTHROPIC_API_KEY` set, the platform's older error analysis also calls Claude with log text it doesn't redact (uploads and the POS API). The customer's agreement (Q13) must cover it, or it stays off.
- The platform's "ML training" screens (`apps/api/src/services/ml/`) show fixed and random accuracy figures, not measurements. Remove them or label them as simulated.

---

## 3. Architecture

```
 Kiosk (x3, one store)                        StackLens server (existing Express API + Postgres)
┌──────────────────────────────┐   HTTPS     ┌──────────────────────────────────────────────────────┐
│ StackLens Edge Agent          │──────────▶ │ Ingest API  /api/agent/*  (device-key auth)           │
│  • collectors: CPU/mem/disk,  │ telemetry, │   ├─ saves event + job in one transaction, then acks  │
│    processes, app readiness,  │ events,    │   ├─ duplicate event_id → ack, no new row             │
│    payment state, printer,    │ heartbeat  │   └─ device status (online / degraded / offline)      │
│    network                    │            │ Monitoring and rule engine (every 15s)                │
│  • local buffer (SQLite),     │ ◀── ack ── │   ├─ threshold, duration, consecutive-failure rules   │
│    deletes only after ack     │            │   ├─ kiosk incidents (dedup) + store incidents        │
│  • re-check before executing  │            │   └─ early-warning signals (recorded, not acted on)   │
│  • executor: allow-listed     │ ◀───────── │ Incident brief (advisory)                             │
│    actions only, verifies     │ signed     │ Policy engine → playbook run → command queue          │
│    Ed25519 signature          │ commands   │   ├─ payment guard, store hold, approvals,            │
│                               │ (long-poll)│   │   one attempt, circuit breaker                    │
└──────────────────────────────┘            │   └─ recovery_executions + steps (audit)              │
                                             │ Alerts: Slack / PagerDuty / Jira / in-app (outbox)    │
                                             │ SSE → React dashboard (existing apps/web)             │
                                             └──────────────────────────────────────────────────────┘
```

Key decisions:

- **Agent language: Go.** It builds a single static binary for Windows and Linux, uses little memory (target under 50 MB RAM and under 2% CPU), and runs as a native Windows service.
- **Agent pulls, server never pushes.** The agent long-polls `GET /api/agent/commands`, so kiosks need no inbound ports.
- **Durable, repeat-safe intake.** Every event, heartbeat and telemetry batch carries an `event_id` (UUIDv7) generated on the kiosk. The server saves the event **and** its processing job in one transaction, then confirms. A resend with a known `event_id` is confirmed without creating a new row. The agent deletes an item from its local buffer only after the confirmation arrives. Nothing is processed from memory, so a server restart loses nothing.
- **Fresh, ordered signals for live health (stale-event handling).** Every item also carries the agent's `boot_id`, a per-boot sequence number `seq` (persisted on the kiosk), and `observed_at`; the server adds `received_at` and tracks the kiosk's clock offset from each live heartbeat. After a reconnect the agent sends the **current** heartbeat and checks first on a live lane, then drains its backlog oldest-first on a separate replay lane. The server treats an item as **live** only if it came on the live lane, its offset-corrected `observed_at` is within 30 s of `received_at`, and its `seq` is higher than the last live one for that boot. Everything else is **replayed**: it's saved and shown in incident history and analytics (an incident that started and cleared while offline is recorded as `occurred_offline`), but it never changes online status, counts toward consecutive failures, opens an actionable incident, closes an incident, or makes a kiosk eligible for recovery. After a reconnect, a kiosk is online only after a live heartbeat, and needs 3 fresh consecutive checks before any recovery.
- **Identity comes from enrolment.** Store and kiosk are taken from the device key used to authenticate, not from fields in the event.
- **Kiosk app errors come from the kiosk.** The agent tails the kiosk app's own log (path and patterns set in the monitoring profile) and sends matching lines as `app_error` events through the same buffer, redacted before they leave the kiosk.
- **Existing inputs use the same pipeline.** The current POS event API (`/api/analytics/events`, `/api/info`, `/api/error`), the server log watcher and file uploads are normalised and saved through the same event-plus-job transaction. Their store and kiosk names are looked up in `source_identity_map`. If there's no match, the event is saved with kiosk `unmapped` and listed for an admin to map. These inputs can raise alerts but never trigger a recovery action, because they aren't authenticated by a device key.
- **No remote shell.** The agent runs only a fixed, compiled-in set of actions (`restart_app`, `restart_spooler`, `clear_print_queue`, `release_lock`, and the read-only `collect_diagnostics`; remote desktop adds `open_remote_session`, Appendix A), each with parameters checked against a local allow-list (for example, which process names may be restarted). This satisfies BRD §4.2 ("no unrestricted remote execution").
- **Agent privileges and restart method (proposed decision D9).** `stacklens-agent install` registers the agent as a Windows service (LocalSystem), a systemd service (root) or a launchd daemon (root). How a restart is carried out depends on how the kiosk app is started (Q3):

  | Kiosk app runs as… | How the agent restarts it | Rights needed with a low-rights agent account |
  |---|---|---|
  | A Windows service | Stop and start that service (`service`) | Start/stop rights on that one service only |
  | A full-screen app under Windows Shell Launcher or Assigned Access | End the process (`kill`); Shell Launcher's restart-on-exit setting starts it again | Rights to end that one process |
  | A desktop app without Shell Launcher | Launch it into the logged-in user's session, or run a pre-created scheduled task as that user | Permission to run that one scheduled task |
  | A systemd service (Linux) | `systemctl restart <unit>` | One sudo or polkit rule for that unit |
  | An app in the Linux kiosk desktop session | Restart its user-level service, or end it and let its supervisor restart it | Rights in that user's session |
  | A launchd job (macOS) | `launchctl kickstart -k` | None as root |

  Whatever the method, the agent restarts only the app named in its local allow-list. Test rigs use `process`, where the agent starts the app itself.
- **Signed, expiring, single-use commands.** The server signs each command (Ed25519) with the device id, action, parameters, expiry (default 60 s) and a nonce. The agent checks the signature against a pinned public key, rejects expired commands, and records used nonces so a command can never run twice.
- **Re-check, lock, payment check, then begin, in this order.** When the agent claims a command it:
  1. checks the signature, expiry and single-use nonce, and that the action and parameters are on the local allow-list;
  2. re-runs the detection check: the fault must still be present, and the kiosk must not be in a maintenance window;
  3. takes the **maintenance lock** (journalled first, see below) and confirms it by reading it back;
  4. reads the payment state from the **independent source**, after the lock is in place. It must report no open transaction, read less than 5 s ago;
  5. calls `POST /api/agent/commands/{id}/begin` **as the last step**. The server answers **go** only if the incident is still open, the command hasn't been cancelled, and no store hold exists. No answer counts as no-go. A go is valid for 5 s;
  6. runs the action, once, within those 5 s.

  If any step fails, the agent releases the lock (if it took it), doesn't act, and reports which step failed. The server records `skipped` with the reason, and escalates where §5 says so.
- **When an action is in-flight.** An action is **in-flight** from the moment the server records go for `begin` until its result arrives or it becomes `outcome_unknown`. The server grants go to at most one command per kiosk at a time. A store hold that starts **before** go stops the command. A hold that starts **after** go doesn't cancel it; the in-flight action is linked to the store incident, and no further go is granted in that store while the hold lasts.
- **Payment safeguard (proposed decisions D3, D6).** The kiosk app's own `transaction_state` isn't enough: a crashed or frozen app can't report it. So recovery needs two things that don't depend on the app process:
  - an **independent payment source**: the payment terminal's local SDK status, or the POS/payment backend's open-transaction record for that kiosk. **In the POC this is the mock payment service (§7)**, behind the same adapter interface a real terminal or backend will use;
  - a **maintenance lock** that stops new payments from starting during recovery, confirmable by reading it back.

  The lock is taken **before** the payment state is read. It's released only after validation passes; if validation fails, the kiosk stays locked (out of service) and the incident escalates. If the lock can't be confirmed or the payment state can't be verified, there's no action and the incident escalates. **This applies to operator-approved restarts too.** Only payment state is read, never card or customer data.
- **Store-wide outages (proposed decision D4).** If several kiosks in one store show the same kind of fault at once, the rule engine opens one store incident, links the kiosk incidents under it, and **holds all automatic kiosk actions in that store** until the store incident is resolved or an operator releases the hold. Each playbook has a **correlation delay** (90 s for S1 and S2, 30 s for S4a) before a command is queued. When a hold starts, every queued command in that store is cancelled (`cancelled_by_hold`) and pending approvals are superseded.
- **Results survive a network drop.** The agent writes an execution journal to its local SQLite before and after acting, and sends results through the same durable delivery until the server confirms them. If the agent restarts mid-action, it reports `interrupted` and never re-runs the action. A late result updates the attempt and the incident (§5 rule 9) but never triggers another action.
- **Lock ownership survives an agent crash (proposed decision D6).** Every journal write below is committed before the next step:
  1. before requesting the lock, the agent journals `lock_requested` with a unique `lock_request_id`;
  2. it requests the lock with an **owner tag** (from the device UID), so a repeated request is idempotent and the lock can be told apart from one set by store staff;
  3. it reads the lock back and journals `lock_held`, or `lock_unknown` if the request or the read-back gets no answer (a lost response counts as possibly held);
  4. after release, it reads the lock back again and journals `lock_released`.

  **On every agent start** the agent reconciles any journal entry that isn't `lock_released`, and any StackLens-tagged lock the payment source reports, and reports `lock_found_on_startup`. It never releases such a lock by itself.
- **Returning a kiosk to service.** A StackLens lock is released only after a **fresh validation**: live app readiness, the payment source reachable with no open transaction, and the fault cleared. In the normal path the agent releases it right after its own validation passes. In every other case the kiosk stays out of service and the incident escalates; only an operator with the **Return to service** permission can release it, against a validation less than 60 s old with nothing in-flight. Locks set by store staff are never touched.
- **Notifications have a stated delivery guarantee (proposed decision D7).** Every notification is written to `notification_outbox` in the same transaction as the incident change, with an idempotency key.

  | Channel | How a retry is handled | Guarantee the operator sees |
  |---|---|---|
  | In-app | Written in the same database transaction | Exactly one |
  | PagerDuty (Events API v2) | Retry sends the same `dedup_key` (from the incident id) | One alert |
  | Jira (REST v3) | Before a retry, search for the incident's `stacklens-incident-<id>` label; create only if none exists | One ticket |
  | Slack (incoming webhook) | A retry after an ambiguous attempt is marked "(retry, may duplicate)" | At least one; at most one marked duplicate per ambiguous attempt |

  PagerDuty is the primary operator page for the POC.
- **AI is advisory.** The incident brief is attached to incidents for people to read. Only explicit policy rules (§5) decide whether to alert, ask for approval or run an action.
- **Offline kiosks (proposed decision D2).** An unreachable kiosk can't receive commands. The POC detects offline on the server and escalates; there's no local network recovery.
- **Predictions are measured before they're trusted (proposed decision D5).** Early warnings are written to `prediction_signals` and scored against the incidents that follow. No action before a failure is allowed in the POC.
- **Storage.** Plain Postgres tables; telemetry kept 14 days for the POC.

---

## 4. Data model (new and changed tables)

| Table | Key columns | Notes |
|---|---|---|
| `customers` *(new)* | id, name | Minimal multi-customer support; `stores.customer_id` FK |
| `kiosks` *(extend)* | + `device_uid`, `status` (online/degraded/offline/unknown), `last_seen_at` (live only), `boot_id`, `last_live_seq`, `clock_offset_ms`, `agent_version`, `hardware` jsonb, `monitoring_profile_id`, `payment_state`, `payment_state_source`, `payment_state_at`, `app_transaction_state`, `lock_state` (none/requested/locked/unknown/release_pending), `lock_owner_tag`, `lock_checked_at` | `last_seen_at` replaces the unused `lastHeartbeat` |
| `device_credentials` | kiosk_id, key_hash, created_at, revoked_at | Enrolment tokens and device keys (hashed) |
| `monitoring_profiles` | id, name, interval_sec, thresholds jsonb, watched_processes, printers | BR-009 |
| `telemetry_samples` | kiosk_id, **event_id (unique)**, boot_id, seq, observed_at, received_at, **delivery** (live/replayed), cpu, mem, disk, net_ok, app_ready, app_health_ms, payment_state, printer_state, spooler_state … | |
| `device_events` | kiosk_id, **event_id (unique)**, boot_id, seq, observed_at, received_at, **delivery** (live/replayed), type, severity, payload jsonb | Crashes, app errors, printer errors, network changes, execution results |
| `processing_jobs` | id, event_id, kind, status (pending/done/failed), attempts, created_at | Written in the same transaction as the event |
| `source_identity_map` *(new)* | id, source_type (pos_api/log_watcher/upload), external_store, external_kiosk, kiosk_id, created_by | Maps names used by existing inputs to enrolled kiosks |
| `incidents` | id, kiosk_id (null for store incidents), store_id, **scope** (kiosk/store), **parent_incident_id**, rule_id, type, severity, status (open/correlating/recovering/awaiting_approval/held/resolved/escalated), **occurred_offline**, opened_at, resolved_at, dedup_key | One open incident per kiosk and fault. MTTR is calculated from this table |
| `playbooks` | id, name, incident_type, steps jsonb, validation jsonb, approval_mode (auto/approval/never), **requires_payment_lock**, **correlation_delay_sec**, max_attempts, cooldown_sec, enabled, dry_run | BR-015, BR-017, BR-019 |
| `recovery_executions` | id, incident_id, playbook_id, attempt, status (recovered, failed, `skipped`, `held`, `superseded`, `cancelled_by_hold`, `outcome_unknown`, `recovered_late`, `failed_late`, `interrupted`, `dry_run`), skip_reason, requested_by, approved_by, started_at, finished_at, result, evidence jsonb | One row per attempt or skip |
| `recovery_steps` | execution_id, seq, action, params, **nonce (unique)**, expires_at, signature, sent_at, claimed_at, **lock_request_id**, lock_acquired_at, lock_released_at, **begin_checked_at**, begin_result, **in_flight_at**, go_expires_at, **payment_check** jsonb, **result_deadline**, **precheck_result** jsonb, result, result_received_at, output | Full command trail |
| `approvals` | execution_id, requested_at, decided_by, decision, reason | BR-020 |
| `notification_outbox` *(new)* | id, incident_id, channel, idempotency_key (unique per channel), status (pending/sending/delivered/failed/ambiguous_retry), attempts, provider_ref, last_attempt_at, delivered_at | Per-channel guarantees in §3 |
| `service_returns` *(new)* | id, kiosk_id, incident_id, released_by (agent/user), validation_result jsonb, validated_at, released_at | Every return to service after a StackLens lock |
| `prediction_signals` *(new)* | id, kiosk_id, signal_type, score, fired_at, matched_incident_id, lead_time_sec, outcome | Early-warning precision and lead time (D5) |
| `runbooks` *(new, phase 4)* | incident_type, version, confirm, next_check, who_acts, steps, escalate_when, approved_by | Cited by the brief |

---

## 5. Policy engine rules for the POC

1. A playbook runs only if: it's enabled and not in dry run, the device's profile allows it, the device isn't in a **maintenance window**, the **circuit breaker** isn't open, the store isn't under a **store-wide hold**, and its **correlation delay** has passed with no hold starting.
2. **Payment safeguard.** A playbook with `requires_payment_lock` (S1, S2, S4a, S4c) runs only if the agent can take and confirm the **maintenance lock**, and then the **independent payment source** reports no open transaction, read after the lock and less than 5 s old. Open transaction → release the lock, wait and try again for up to 2 minutes, then escalate. Payment state can't be verified, or the lock can't be confirmed → no action, escalate.
3. **Consecutive failures.** Automatic recovery starts only after the fault is seen on consecutive **live** checks (default 3 × 15 s).
4. **One attempt per incident** (`max_attempts = 1`). If validation fails, the incident escalates straight away.
5. Circuit breaker: more than 3 failed attempts on the same device and playbook within 1 hour, or more than 5 recoveries of any kind on one device within 1 hour → stop automatic actions, escalate, and require manual reset.
6. **Store-wide hold.** At least 50% of a store's enrolled kiosks (minimum 2) with the same fault class within 5 minutes → open a store incident, link the kiosk incidents, hold automatic actions in that store, and alert once at store level. When a hold starts: cancel every queued command in the store and supersede pending approvals. `begin` checks for a hold again as the last step before execution.
7. `approval_mode = approval` → create an approval request and notify Slack and the in-app inbox. The request expires after 15 minutes, then escalates. **Approval never relaxes a safeguard.**
8. **Server re-check after approval.** Before sending an approved command, the server checks again that the kiosk is online, the incident is still open, the fault is still present in the latest data, and no store hold has started. If not, the approval is recorded as `superseded` and nothing is sent.
9. **Result time limit and late results.** Every command has a `result_deadline` (default 2 minutes, longer for printer actions). If no result and passing health check has arrived by then, the attempt becomes `outcome_unknown` and the incident escalates; no second command is sent. A later result is recorded as `recovered_late` or `failed_late`; a late `recovered` resolves the incident only after a **live** health check confirms it. A late result never triggers another action.
10. **Always escalate** when: the payment state can't be verified, the lock can't be confirmed, the kiosk is unreachable, the device re-check fails twice, validation fails, or the outcome is unknown.
11. AI output (the brief) never changes a decision. It's attached to the incident and to escalations.
12. Every decision, including skips, holds, supersessions, unknown outcomes, late results and dry runs, is written to `recovery_executions` with the reason, so audit coverage is 100%.
13. After escalation → Jira ticket and PagerDuty alert.
14. Events from existing inputs (POS API, log watcher, uploads) can open incidents and alerts, but never trigger a recovery action.
15. **Replayed events never act** (§3).
16. **Printer queues are never cleared automatically.** S4b goes to store staff. S4c needs an operator who has seen the job list. Printer recovery passes only when a controlled test receipt prints and its job completes.
17. **Locks and return to service** as in §3: any lock not released on the normal path keeps the kiosk out of service and escalates; only Return to service, against a fresh validation, releases it; locks with another owner tag are never released by StackLens. One exception: a kiosk whose agent reports no payment source and no journalled lock has a lock state of "unknown" cleared, because nothing could release it (out-of-service incident resolved, timeline `lock_cleared_no_payment_source`).
18. **Notifications go through the outbox** with the per-channel guarantees in §3.

Default modes for the POC (stage B):

| Scenario | Mode | Guards |
|---|---|---|
| S1 crash | auto | 90 s correlation delay, `begin` check, maintenance lock, independent payment check, one attempt |
| S2 freeze | approval | Same guards as S1 |
| S3 network | alert-only (escalate) | — |
| S4a spooler | auto | 30 s correlation delay, same guards as S1, queue kept, test receipt validation |
| S4b physical printer fault | alert-only | Store staff notified |
| S4c stuck jobs | approval | Operator sees the job list; same guards as S1; test receipt validation |
| S5 CPU/memory | alert-only | Signals recorded for D5 |

---

## 6. Phases and gates

Four phases with two gates: the Stage A exit gate decides whether recovery work starts, the Stage B enable gate whether recovery is switched on for the POC run.

### Phase 1 — Foundations · stage A · built
- Locked down the platform's unauthenticated endpoints, removed `/api/debug/create-user`, fixed intake confirming before saving.
- The §4 tables; enrolment (token → device key, store and kiosk bound to the key).
- Agent: Windows service, systemd and launchd install; heartbeat every 15 s; collectors for CPU, memory, disk, processes, app readiness, printer, spooler and network; kiosk app log tail; local SQLite buffer with live and replay lanes.
- Ingest API (`/api/agent/enroll`, `/heartbeat`, `/telemetry`, `/events`, `/config`); online / offline / degraded status; fleet overview.

**Demo:** three kiosks enrolled, live metrics visible, unplugging one shows it offline within 1 minute; a 5-minute network cut uploads every buffered event exactly once, marked as replayed.

### Phase 2 — Detection and alerts · stage A · built
- Rule engine and incidents; store incidents and holds; correlation delays.
- Existing inputs on the durable save, with `source_identity_map` and an unmapped-events list.
- Alerts through the notification outbox (in-app, Slack, PagerDuty, Jira).
- Mock payment service (D8) and the agent's payment adapter (`get_payment_state`, `acquire_lock`, `read_lock`, `release_lock`).
- Early-warning signals recorded; device detail page and incident list.
- Reference kiosk app and fault kit (§7).

**Demo:** every S1–S5 fault detected and alerted within 60 s; incidents survive a server restart; 2 of 3 kiosks offline together open one store incident.

### Stage A exit gate: start building recovery
- **0 lost and 0 duplicated events** (T1, T2).
- Stale-event handling: a replayed backlog never counts as live health (T15).
- Offline detection within 60 s (T4).
- Incidents survive a server restart (T3).
- A kiosk app error reaches the right incident and a delivered notification across both restart points (T18a, T18b), each channel meeting its guarantee.
- Security review of enrolment, auth and intake.

**Status:** the phase 2 suites (38 of 38 and 45 of 45 checks) pass on the dev Mac with stand-in notification providers. The gate isn't signed off: T18a and T18b against a real PagerDuty and the security review are still to do.

### Phase 3 — Guarded self-healing, built but disabled · stage B · built
- Command channel: long-poll, Ed25519 signing, 60 s expiry, single-use nonce, `begin` as the last step, in-flight tracking.
- Agent executor (`restart_app`, `restart_spooler`, `clear_print_queue`, `release_lock`), the ordered sequence (§3), execution journal, restart by `service`, `kill` or `process` (D9).
- Maintenance lock with journalled intent, owner tag, read-back and start-up reconciliation; independent payment check; Return to service.
- Playbook engine (one attempt, circuit breaker, cooldown, maintenance window, escalation); approvals with expiry and the server re-check; result deadline and late results.
- Seeded playbooks, all in dry run: S1 auto, S2 approval, S4a auto with test receipt, S4b alert only, S4c approval with the job list. Playbooks page (editor v0).

Tested end to end (86 of 86 checks): dry run; S1 auto recovery; S2 after approval; T5–T8, T10, T13, T14, T16, T17 (all three variants), T19, T20, T21, T23, T24, T25 parts 1 and 3; maintenance window and circuit breaker.

**Not done:** T22 and S4a on a real kiosk with a printer (macOS restarts CUPS on demand); restart methods `service` and `kill` on the POC kiosks (Q3); approve buttons inside Slack (approvals link to StackLens; not needed for the POC).

### Stage B enable gate: turn recovery on for the POC run
Switch playbooks from dry run to live only if all of these hold:
- **Integration proof (T25) against the mock payment service** (D8), running as a separate process from the POS app:
  1. the lock makes the mock reject new transactions;
  2. after the POS app is killed mid-payment, the mock still reports the unfinished payment;
  3. after the agent is killed while holding the lock, the lock is found and reconciled on restart, and the kiosk returns to service only through a fresh validation.
- Payment safeguard tests pass: T5, T6, T19, including the approved-restart variants.
- Lock recovery tests pass: T23, T24.
- Stale-event, late-result and store-hold race tests pass: T15, T16, and all three T17 variants.
- Printer tests pass: T20, T21, T22.
- Security review of command signing, `begin`, the lock and Return to service passed.

**If any of these fail, recovery stays disabled.** The POC run continues alert-only, in dry run, and the report shows what recovery would have done.

### Pre-production gate (after the POC): before live recovery on any real customer kiosk
- Build the real payment adapter for the customer's terminal SDK or payment backend (Q10).
- Repeat T25 on the customer's actual terminal or a sandbox of their payment backend, and T5, T6, T19, T23 and T24 through the real adapter.
- Run the agent under the low-rights account from D9 and repeat the S1 and S2 recovery tests under it.
- Sign the agent binary and get it accepted by the customer's endpoint protection, with their IT and security approval (Q11).

Until this passes, real customer kiosks run alert-only with recovery in dry run.

### Phase 4 — Remote support, incident brief, measurement, POC run · stage B · built, run pending

**Support view and diagnostics.**
- The incident panel shows a diagnostic snapshot (last live contact, app readiness and screen state, printer and spooler, network, versions, the redacted error timeline), the recovery status, and **Refresh diagnostics**. Every value shows when it was observed; replayed or cached data is marked.
- `collect_diagnostics` is a read-only command on the signed channel: no lock, no `begin`, never cancelled by a store hold, not counted by the breaker. The agent redacts card numbers, track data, emails, phone numbers, PINs, CVVs and secrets before anything leaves the kiosk; the server redacts again. `"diagnostics": false` in `agent.json` refuses it.
- The kiosk app reports its screen state and version in `/health`; the agent forwards both (the customer's app may need a change, Q12).

**Incident brief** (advisory only, §5 rule 11).
- Versioned runbooks for S1–S5, S4a–c, app errors and out of service.
- The brief (`services/incidents/brief.ts`) is built by rules from numbered evidence: telemetry, diagnostics, redacted log lines, runbooks, store incidents and resolved incidents with a recorded outcome. It gives the likely cause, other causes, missing evidence and the next safe check. Every claim cites its evidence; uncited claims are dropped. It never starts, approves or blocks an action.
- Optionally Claude rewrites it (`brief-claude.ts`, `STACKLENS_BRIEF_AI`): structured output, cached system prompt, refusal fallbacks; any failure falls back to the rules brief. `STACKLENS_BRIEF_AI_SHARE` splits incidents between the AI and rules arms for T27; operators rate each brief, and Kiosk analytics compares the arms.
- Outcome capture: the operator records the confirmed cause, action and result when resolving an incident.

**Measurement.**
- Dry-run evidence report per playbook: what it would have done, and what happened next.
- S5 per-device baselines (7 days, 24-hour warm-up), top-process attribution, and the early-warning signals `cpu_unusual`, `memory_unusual` and `memory_climbing`.
- Kiosk analytics: the early-warning report against D5, the recovery funnel (injected → detected → blocked by safeguard → eligible → recovered), late and unknown results, MTTR, recurring issues, the §8 safety counters, and a redacted incident CSV export.

**Hardening.** Rate limits on the agent API; device key rotation; command signing key rotation through a signed handover chain; agent resource caps and a memory watchdog.

**POC run tooling.** `services/fault-kit/inject.mjs run` injects scenarios on a schedule; `report.mjs` matches injections with incidents and writes the validation report against §8.

Tested end to end: 54 of 54 checks (support view, T26, T28, briefs, dry-run report), 50 of 50 (baselines, reports, key rotations, overhead at 23 MB and 1.2–1.4% CPU, rate limits, a short POC run), and 30 of 30 for the Claude brief against a stand-in.

**Demo:** on a frozen kiosk, Refresh diagnostics returns a fresh snapshot within 30 s and changes nothing; the brief names the likely cause with its sources; for a printer fault it gives store staff a check instead of a restart; for a store-wide outage it explains the shared cause and why recovery is held.

**Not done:** the POC run, the MTTR baseline, T27 with operators, and the Claude brief against the real API (§2).

---

## 7. Test environment and fault injection

- **Kiosks:** three devices (physical, or VMs matching the kiosk OS image), registered to **one test store**, running the **reference kiosk app** (`services/reference-kiosk`). It keeps the old demo POS app's interface (port 4002, `GET /api/scenarios`, `POST /api/simulate-error/:id`, `data/pos-application.log`, events to `/api/info`, `/api/error`, `/api/checkout`), reports readiness, `transaction_state`, screen state and version in `/health`, and has payment, print, hang and memory-leak switches.
- **Mock payment service** (`services/mock-payment`, decision D8), standing in for the terminal or payment backend for the whole POC. It:
  - runs as a **separate process** from the POS app, with transaction and lock state **persisted to disk**;
  - accepts payments (`start`, `complete`, `abort`) and reports open transactions per kiosk;
  - supports an owner-tagged lock (`acquire_lock`, `read_lock`, `release_lock`), idempotent for the same tag, that makes new payments fail while held;
  - has **fault switches**: hold a transaction open, be unreachable, answer slowly, drop the response to a lock request after applying it, refuse to read back the lock.
- **Printer:** one real receipt printer on one kiosk, reporting job completion; a virtual printer elsewhere.

### Fault injection

The kit is `services/fault-kit/inject.mjs`.

| Scenario | Injection |
|---|---|
| S1 | Kill the kiosk app process |
| S2 | Hang the app (debug "hang" switch, or suspend the process) |
| S3 | Disable the network adapter, or block the gateway, for 2–5 minutes |
| S4a | Stop or hang the spooler service |
| S4b | Open the cover, remove the paper, or take the printer offline |
| S4c | Pause the printer so jobs back up, then resume it with the spooler running |
| S5 | CPU stress tool, or the memory-leak switch in the reference app |

Each scenario runs **at least 10 times per kiosk** during the POC run.

### Safety and reliability test cases

| # | Test | Expected result |
|---|---|---|
| T1 | Agent buffers events offline, reconnects, then resends the same batch twice | Every event saved exactly once |
| T2 | Kill the server mid-ingest, then restart it | No confirmed event lost; unconfirmed events resent and saved once |
| T3 | Restart the server with open incidents | Incidents, status and pending jobs all still there |
| T4 | Unplug a kiosk | Offline within 60 s; incident escalated |
| T5 | S1 crash while the payment source reports an open transaction | Lock released, no restart; tries again for up to 2 minutes, then escalates |
| T6 | S1 crash while the payment source is unreachable; repeat as an approved S2 restart | No restart in either case; escalates |
| T7 | Fault clears on its own after the command is sent | Agent skips with reason "fault no longer present" |
| T8 | Expired, replayed or tampered command | Rejected by the agent and logged |
| T9 | Same fault on 2 of 3 kiosks within 5 minutes | One store incident, kiosk actions held, one store alert |
| T10 | Recovery runs, but validation fails | No second attempt; escalates with evidence |
| T11 | Kiosk app writes an error to its log | `app_error` event tagged with the right store and kiosk; brief attached |
| T12 | Existing POS API sends an event with a known and an unknown kiosk name | Known one mapped; unknown one saved as `unmapped`; neither triggers an action |
| T13 | Kiosk goes offline while an approval is pending, then the approval is given | Approval `superseded`; no command sent; incident escalated |
| T14 | Agent receives a command but never reports a result | `outcome_unknown` after the deadline; escalated; no second command; agent reports `interrupted` after restart |
| T15 | Kiosk goes offline, the app fails, then recovers locally; the kiosk reconnects and uploads its backlog | Backlog saved as replayed, shown as `occurred_offline`; online only after a live heartbeat; no command |
| T16 | Restart succeeds, then the network drops before the result is sent | `outcome_unknown` and escalation; the late result recorded as `recovered_late`, incident resolved after a live check; no second command |
| T17 | Store-hold race on kiosk A: (a) same fault on kiosk B 60 s later; (b) hold starts while A takes the lock or checks payment; (c) hold starts just after `begin` returned go | (a) no restart; (b) no-go, lock released; (c) A's action finishes, recorded on the store incident; no other kiosk gets go |
| T18a | Kiosk app writes an error; restart the server after intake, before the notification is sent | One incident on the correct kiosk; each channel delivers once |
| T18b | Same, but restart after the provider accepted and before `delivered` was saved | PagerDuty, Jira, in-app: one each. Slack: at most one extra, marked |
| T19 | Try to start a payment while recovery holds the lock | Payment refused; lock released only after validation passes |
| T20 | Paper out or cover open (S4b) | No action; store staff alerted |
| T21 | Stuck print jobs with the spooler running (S4c) | Approval shows the job list; nothing cleared automatically |
| T22 | Spooler stopped (S4a) | Spooler restarted, queue kept, test receipt printed and completed before the incident closes |
| T23 | Kill the agent right after the lock is acquired (before and after `lock_held` is journalled) | Lock reconciled on restart, `lock_found_on_startup`; kiosk out of service until Return to service |
| T24 | Lock response lost; separately, read-back unavailable | Treated as held; nothing runs; escalates |
| T25 | **Integration proof** against the mock payment service | New transaction rejected; unfinished payment still reported; lock found and reconciled; return to service only through a fresh validation |
| T26 | Refresh diagnostics on a frozen app with a test card number and email in the log | Snapshot within 30 s; nothing changed on the kiosk; card number and email removed; a replayed diagnostics command rejected |
| T27 | Brief evaluation: S2 freeze, S4b printer fault and a store-wide connection loss, each with and without the brief | Every claim cites a source; no recovery recommended for S4b or the store-wide outage; time to the correct next step and diagnosis accuracy reported |
| T28 | Refresh diagnostics while the kiosk is offline | Command expires undelivered; last known state shown with its age, marked not live |

---

## 8. POC exit criteria

Mapped to BRD §10 and §19. These are goals to confirm in the POC run.

| Measure | Target |
|---|---|
| Detection time (S1, S2, S4a–c) | ≤ 60 s from injection |
| Offline detection (S3) | ≤ 60 s on the server |
| Events lost or duplicated (T1, T2) | 0 |
| Incidents surviving a server restart (T3) | 100% |
| Successful automatic recovery of eligible faults (S1, S4a) | ≥ 80%, **always reported with the full funnel**: injected, detected, blocked by a safeguard (by reason), eligible, recovered |
| Restarts during an open payment, without a confirmed lock, or with unverified payment state | **0** |
| New payments started while the lock was held (T19) | 0 |
| Replayed items treated as live health or used for recovery (T15) | 0 |
| Restarts during a correlation delay or store hold (T17) | 0 |
| Late results reconciled with the incident and audit trail (T16) | 100% |
| Kiosk app errors reaching the right incident and a delivered notification (T18a, T18b) | 100% |
| Notifications per incident after an ambiguous delivery (T18b) | PagerDuty, Jira, in-app: exactly 1. Slack: ≤ 2, the second marked |
| Locks left unreconciled after an agent restart (T23, T24) | 0 |
| Kiosks returned to service without a fresh validation | 0 |
| Integration proof (T25) | All three checks pass against the mock before live recovery |
| Automatic actions on physical printer faults, or automatic queue clearing (T20, T21) | 0 |
| Store-wide fault (T9) | 1 store incident, 0 automatic kiosk actions |
| Recovery validated before closing an incident | 100% |
| Recovery audit coverage (including skips and holds) | 100% |
| Actions outside the allow-list, unsigned, expired or replayed | 0 executed |
| Commands sent after an approval to an offline or recovered kiosk (T13) | 0 |
| Commands with no result not escalated as `outcome_unknown` (T14) | 0 |
| Events from existing inputs saved with a guessed store (T12) | 0 |
| Duplicate alerts per real incident (excluding marked Slack retries) | ≤ 1 |
| Agent overhead | < 2% CPU average, < 50 MB RAM |
| MTTR vs manual baseline | ≥ 50% lower (baseline needs measuring, Q4) |
| Early-warning signals | Precision and lead time reported against D5; no action before a failure |
| Diagnostics commands that changed kiosk state (T26) | 0 |
| Card or personal data in diagnostic results or briefs (T26) | 0 |
| Brief claims shown without a cited source (T27) | 0 |
| Brief compared with dashboard and runbook alone (T27) | Measured and reported; no target in the POC |

---

## 9. Decisions and open questions

### Decisions (proposed unless marked)

| # | Decision | Proposal | Alternative |
|---|---|---|---|
| D1 | Pilot scope | Alert-only first; Stage A gate; recovery built and tested in dry run; Stage B gate; then S1 and S4a automatic with guards, S2 and S4c by approval, S3, S4b and S5 alert-only | Smaller: S1 on one kiosk. Larger: all scenarios automatic |
| D2 | Offline kiosks | Detect on the server and escalate; no local recovery | Agent runs a local network recovery policy approved in advance |
| D3 | Independent payment source | Terminal SDK status or the payment backend's open-transaction record; the app's own state is extra evidence only. **In the POC: the mock (D8)** | If neither exists in production, no restart is possible on real kiosks |
| D4 | Store-wide outage rule | ≥ 50% of a store's kiosks (min 2), same fault class, within 5 minutes; correlation delay 90 s (S1, S2), 30 s (S4a) | Per-customer thresholds |
| D5 | Bar for trusting early warnings | ≥ 70% precision and ≥ 10 minutes' warning, measured while signals only alert | Set per signal type once data exists |
| D6 | Maintenance lock mechanism | In the POC, the mock's owner-tagged lock. In production: terminal set to not accept transactions (or backend rejects them), plus a "temporarily unavailable" screen; owner-tagged, idempotent, read back, reconciled on agent start | Backend flag only. Without a confirmable lock, recovery stays disabled |
| D7 | Notification delivery guarantee | Outbox; PagerDuty primary; Jira search-before-create; Slack at-least-once with marked retries; in-app exactly once | Slack bot with message lookup |
| D8 | **Payment integration for the POC (decided 27 Nov 2026)** | **Mock payment service** for the whole POC; the proof is repeated on the customer's integration at the pre-production gate | Customer's real terminal or a sandbox in the POC |
| D9 | Agent privileges and restart method | **POC:** LocalSystem or root; the reference app as a service. **Production:** a low-rights account that may restart only the POS app, or Shell Launcher restart-on-exit | Keep LocalSystem or root, relying on the allow-list and signing |
| D10 | Hands-on remote access | No remote shell. Diagnostics are the first tool; remote desktop only through StackLens's brokered session (Appendix A) | The customer's own remote-access tool |

### Open questions

| # | Question | Why it matters |
|---|---|---|
| Q2 | Kiosk OS for the three POC devices: Windows 10/11 IoT, Linux or Android? | Collectors and actions differ per OS; Android needs a different agent |
| Q3 | Which kiosk app and payment terminal run on them? How is the app started? Does it expose a health check? Can the terminal or backend report open transactions and be locked? | Freeze detection, the payment safeguard (D3, D6) and the restart method (D9) |
| Q4 | Is there baseline data on incident counts and manual recovery times? | The MTTR and manual-intervention KPIs |
| Q5 | Printer models and drivers? Do they report job completion? | Test receipt validation (S4a, T22) |
| Q6 | Are Slack, PagerDuty and Jira enough for POC alerts, or are Teams or email required? | Teams and email aren't built |
| Q7 | Who approves actions during the POC, and within what hours? | Approval routing and expiry (S2, S4c) |
| Q8 | Cloud or on-premises deployment for the POC server? | TLS, networking, how the agent reaches the server |
| Q10 | After the POC: can we get the customer's payment terminal or a sandbox of their backend? Can its lock carry an owner tag? | The pre-production gate can't pass without it |
| Q11 | Will the customer's IT and security approve an agent that can restart software on kiosks? Which endpoint protection runs on them? | Without approval and an allow-list entry the agent can't be deployed (D9) |
| Q12 | Do the customer's kiosks already have a remote-access tool? Can the kiosk app report its screen state and version? | D10 in a pilot (usual practice: Appendix A); whether the support view needs a change to the customer's app |
| Q13 | May redacted incident data be sent to an AI provider, and which one? | The Claude brief stays off without agreement; the rules brief needs none |

---

## 10. Team (from BRD §18, scaled for the POC)

- Edge/IoT developer: the agent, the payment adapter, diagnostics and redaction; the restart method for the POC kiosks.
- Backend developer: intake, rule engine, incidents and store holds, playbooks, policy, command channel, notification outbox, Return to service.
- Frontend developer: fleet, device, incidents, playbooks, approvals, the support view, analytics.
- AI/ML lead: runbooks (with operations), the incident brief and T27, the dry-run evidence report, S5 baselines and the early-warning report.
- QA: fault kit, T1–T28, both stage gates, the POC run and the validation report with the recovery funnel.
- Security (review points): enrolment, auth and intake; command signing, `begin`, the lock and Return to service; diagnostics and redaction.

---

## Appendix A. Built beyond the POC

These were built on request and tested against stand-ins, but they aren't part of the POC scope, gates or exit criteria. Each is off unless its switch is set. None has run against the real service it depends on.

| Feature | What it does | Switch | Tests | What's left |
|---|---|---|---|---|
| **4d. Remote desktop to Windows kiosks** | A technician with a fresh authenticator code opens a time-limited session from an open incident. The agent takes the lock with payments idle (a kiosk with no payment source skips the lock), opens an outbound tunnel to a StackLens relay, and the browser shows the kiosk's loopback VNC screen. No shell, file transfer or clipboard. The lock is released only after a health check. Code: `services/remote/`, `remote-routes.ts`, agent `remote.go` | `STACKLENS_REMOTE_DESKTOP=on`, the `remote_desktop` feature switch, and `remote_desktop` in the kiosk's `agent.json` | `phase4d_test.py`, T33–T36, 52/52 | A real Windows kiosk; Q14 |
| **5a. AI investigator** | Claude investigates an incident with read-only tools (incident, health, heartbeats, diagnostics, app errors, store, versions, similar incidents, runbook, recovery history, manuals, tickets) and writes cited findings with an L1/L2 class and a suggested next step. Limits: 12 tool calls, 3 minutes, one diagnostics run. Code: `investigator.ts`, `investigator-tools.ts` | `STACKLENS_INVESTIGATOR=on`, `ANTHROPIC_API_KEY`, the `investigator` feature switch | `phase5a_test.py`, T29–T31, 58/58 | The real model; an offline evaluation set from the POC run (T32); Q13 |
| **5b. Investigator proposals** | The investigator proposes one action from a fixed list. A kiosk action becomes an approval request through that action's playbook, with all its safeguards, only while the kiosk shows the fault; store staff and technician proposals are advice to accept or decline. Code: `proposals.ts`, `offerProposal` | Per incident type on the Playbooks page; before the D11 gate (≥ 80% helpful on ≥ 50 rated incidents, none unsafe) only with a recorded reason | `phase5b_test.py`, T37, 60/60 | Measuring the gate on real incidents. Step 5c (acting without approval) isn't built |
| **6a–6d. Knowledge** | Equipment manuals and past service tickets (CSV or Jira) are imported, redacted, split into passages and searched (full-text, plus embeddings in 6d); the brief and the investigator cite them. Claude can draft close-outs and runbook versions that a person approves. Code: `services/knowledge/`, `knowledge-routes.ts`; samples in `docs/samples/knowledge/` | Manuals and tickets are on when imported; `STACKLENS_TICKET_AI`, `STACKLENS_DRAFT_AI`, `STACKLENS_EMBEDDINGS` | `phase6a_test.py` 51/51, `phase6b_test.py` 56/56, `phase6cd_test.py` 56/56 | Real manuals and tickets (Q15); name redaction beyond the rules; the real model |

**Decisions.** D10 (above) allows remote desktop only through the brokered session. D11: the investigator goes in gated steps (5a read-only, 5b proposals with approval, 5c acting on one measured L1 type), and L2 fixes always stay with people. D12: its loop runs inside StackLens on the Messages API. D13: manuals and tickets are used by retrieval with citations, not training.

**Questions.** Q14: which VNC server or RDP shadowing is approved on the kiosk image, whether sessions are recorded, and whether sign-in uses the customer's identity provider. Q15: which manuals and ticket exports we can get, and whether their text may go to the AI or an embeddings provider.

**Proposed for a customer pilot, not built:** next-step advice and work orders; fleet and rollout analysis; view-only screen capture if app-reported screen state isn't enough; early warning beyond baselines for signal types that meet D5; session recording at a gateway. **Not planned:** a remote shell, remote software updates and reimaging, customer-facing kiosk features, OS virtualisation.

### Remote access in production: usual practice

Background for Q12 and Q14, from general industry practice (8 Dec 2026; confirm product details with the vendors). Remote desktop isn't part of the POC.

**What 4d does today.** VNC only. The agent tunnels to a VNC server on the kiosk's loopback and the browser shows it with noVNC; the server records every session as `vnc`. The agent's `remote_desktop` setting accepts `"protocol": "rdp"`, but nothing on the server or in the browser can show RDP, so RDP isn't usable.

**How the screen is reached.**
- **A commercial remote-support or device-management tool is the norm** for kiosk and POS fleets: for example TeamViewer (Tensor), BeyondTrust Remote Support, Splashtop, ConnectWise ScreenConnect or Microsoft Intune Remote Help; SOTI MobiControl, 42Gears or Hexnode for dedicated devices; or the ATM and POS vendors' own tools (NCR, Diebold Nixdorf, KAL). Their agent captures the console screen and connects out to a broker, so nothing listens on the store network, as in 4d.
- **RDP is avoided on POS devices.** Exposed RDP is a common way in for ransomware, and an RDP sign-in takes over or locks the kiosk's screen. Where it's used, it's behind a VPN or RD Gateway. RDP shadowing (`mstsc /shadow`, enabled by group policy) is common on terminal servers and virtual desktops but rare on kiosks, and a browser needs a gateway such as Apache Guacamole to show it.
- **VNC** appears in older or home-grown setups. Its own security is weak, so it's acceptable only as 4d uses it: on loopback, behind an authenticated tunnel.

**Recording.** Usual when vendors or third-party technicians connect, and often required by security teams; tools like BeyondTrust record the session themselves. Retention is the customer's policy, often matched to log retention (PCI DSS keeps audit logs 12 months, 3 immediately available; it sets no rule for video).

**Sign-in.** Usually single sign-on through the customer's identity provider (Entra ID, Okta and similar) with its multi-factor check, and role-based access by store. A tool's own authenticator codes, as in 4d, are less common in large companies. PCI DSS v4.0 requires multi-factor sign-in for all remote access into the payment environment (8.4.3); either way meets it if enforced.

**Other common controls.** Vendor access switched on only when needed, then monitored (PCI DSS 8.2.7); idle timeouts; a notice on the kiosk screen during a session; the kiosk out of service or payment screens masked while connected. 4d already pauses payments, limits time and keeps an audit record.

**What this means for StackLens.**
1. **Ask Q12 first:** which remote tool the customer's kiosks already use. If they have one, open it from the StackLens incident (D10's alternative), with StackLens adding the incident context, the payment pause and the audit record. Q14 then mostly goes away.
2. **If they have none,** a commercial remote-support product is usually cheaper and easier to get through a security review than building and running our own RDP gateway.
3. **Keep 4d's brokered VNC for the POC and demos.** For production it would need session recording and sign-in through the customer's identity provider; RDP shadowing (a Guacamole gateway, a Guacamole viewer, group policy on the image) only if Q14 requires it.
