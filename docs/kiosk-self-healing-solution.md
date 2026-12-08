# StackLens Kiosk Self-Healing — End-to-End Solution

Version 1.5 (proposed) · 7 Dec 2026 · Companion to the delivery plan [kiosk-self-healing-poc-plan.md](kiosk-self-healing-poc-plan.md) (v0.19), which holds the POC's data model, rules, gates and test cases; features beyond the POC are in its Appendix A.

StackLens already receives POS events, watches server logs, analyses uploaded files, stores errors in PostgreSQL, shows dashboards, suggests causes with AI, and sends alerts to Slack, PagerDuty and Jira. This solution keeps all of that and adds four things:

1. a **kiosk agent** that reports health and runs a small set of safe recovery actions;
2. **reliable event delivery**, so nothing is lost or counted twice, and replayed data is never mistaken for live health;
3. **persistent incidents**, grouped per kiosk and per store;
4. **guarded, verified recovery**, with every step recorded.

AI stays advisory. Explicit policy rules decide whether to alert, ask for approval, or act.

Later phases add tools for the people who fix what recovery can't: remote diagnostics and remote desktop, an AI incident brief, a read-only AI investigator, and a knowledge base of equipment manuals and past service tickets (§7).

**Payment integration in the POC (decision D8):** the POC uses a **mock payment service** in place of the customer's payment terminal or backend, behind the same interface a real integration will use. The POC proves the recovery design and its safeguards; the customer's real payment integration must pass the same checks before recovery runs on real customer kiosks.

---

## 1. Systems and where they run

```mermaid
flowchart LR
    subgraph KIOSK["Kiosk (each device)"]
        APP["Kiosk / POS app"]
        PAY["Payment terminal<br/>(mock in the POC)"]
        AGENT["StackLens agent<br/>checks health, keeps events,<br/>runs approved fixes"]
        AGENT -- "checks health, reads log" --> APP
        AGENT -- "checks payments,<br/>pauses new ones" --> PAY
        AGENT -- "restarts if needed" --> APP
    end

    subgraph SERVER["StackLens server (cloud VM or on-prem)"]
        PROXY["HTTPS reverse proxy :443"]
        API["StackLens API + web :4001<br/>events, incidents,<br/>fix decisions"]
        WORKER["Background workers<br/>health checks, timers"]
        PY["Python AI service :8001<br/>internal only"]
        DB[("PostgreSQL :5432<br/>internal only")]
        PROXY --> API
        API --> DB
        WORKER --> DB
        API --> PY
    end

    EXISTING["Existing inputs<br/>POS event API, server log watcher,<br/>file uploads"]
    EXT["Slack / PagerDuty / Jira<br/>AI provider"]
    OPS["Operator browser"]

    AGENT -- "outbound HTTPS 443 only" --> PROXY
    EXISTING --> API
    API -- "alerts, tickets, AI calls" --> EXT
    OPS -- "HTTPS, login required" --> PROXY
```

| Where | What runs | Network rule |
|---|---|---|
| Kiosk | Kiosk/POS app, StackLens agent, and the mock payment service in the POC (the customer's payment terminal or backend link after it) | Outbound HTTPS 443 only; nothing listens for inbound connections |
| StackLens server | Reverse proxy, API + web, monitoring workers, Python AI, PostgreSQL | Only 443 exposed; 4001, 8001 and 5432 stay private |
| External | Slack, PagerDuty, Jira, AI provider | Called outbound from the server only |
| Operator | Browser on the StackLens dashboard | HTTPS with login and roles |

---

## 2. Collect and store signals

```mermaid
flowchart TD
    A["Register the kiosk<br/>and link it to a store"] --> B["Agent collects health checks,<br/>app errors, printer, disk,<br/>network and payment status"]
    B --> C["Kiosk keeps a copy of each event<br/>until the server confirms it"]
    C --> L["Send current status first"]
    C --> R["Then send any saved backlog"]
    L --> D["Server checks the kiosk's<br/>identity and the event"]
    R --> D
    E["Existing inputs:<br/>POS events, server logs, uploads"] --> F["Match to a known kiosk"]
    F -->|Matched| G
    F -->|Unknown| U["Admin maps it later"]
    U --> G
    D --> G["Server saves the event<br/>and its work item together"]
    G -->|Saved| H["Server confirms receipt"]
    H --> K["Kiosk deletes its copy"]
    G -->|"Failed or no reply"| I["Kiosk resends the same event,<br/>no duplicates"]
    I --> D
    G --> Q{"Current status<br/>or old backlog?"}
    Q -->|Current| J["Update kiosk health"]
    Q -->|Old| P["Keep for history only"]
```

- **Identity.** Agent events take their store and kiosk from the enrolled device key, never from the event body. Events from existing inputs are mapped through `source_identity_map`; unknown names are saved as `unmapped` instead of being guessed.
- **No loss, no duplicates.** The server confirms only after the event and its processing job are saved together. A resend with a known event ID is confirmed without a new row. The agent keeps events until confirmed, so it can replay them after a network or server outage.
- **Live vs replayed.** An item is live only if it came on the live lane, its observed time (corrected for the kiosk's clock offset) is within 30 s of arrival, and its sequence number is newer than the last live one. Replayed items stay in incident history (an incident that started and cleared while offline is marked `occurred_offline`) but never change online status, count toward consecutive failures, open an actionable incident, close one, or make a kiosk eligible for recovery. After a reconnect, a kiosk is online only after a live heartbeat, and needs 3 fresh checks before any recovery.
- **App errors from the kiosk.** The agent tails the kiosk app's log and sends matching lines as `app_error` events, so StackLens's existing log analysis and AI suggestions work on errors tied to a real device.
- **Existing inputs can alert, never act.** They aren't authenticated by a device key, so they can open incidents and alerts but never trigger a recovery action.

---

## 3. Detect and triage incidents

```mermaid
flowchart TD
    A["Current kiosk status<br/>and regular check-ins"] --> B["Evaluate rules by kiosk and store"]
    B --> C{"Fault seen several times,<br/>or kiosk silent?"}
    C -->|No| D["Update the dashboard"]
    C -->|Yes| E["Open one incident<br/>per kiosk and fault"]
    E --> W["Wait briefly in case<br/>other kiosks fail too"]
    W --> F{"Several kiosks in<br/>the same store?"}
    F -->|Yes| G["One store incident,<br/>no kiosk restarts"]
    F -->|No| H["Decide whether to fix<br/>(section 4)"]
    G --> I["Show on dashboard<br/>and notify operators"]
    H --> I
    E --> J["AI suggests likely cause<br/>and next steps"]
    J --> I
    E --> PS["Record early warnings<br/>to measure later"]
```

- **Silent failures.** Scheduled heartbeat checks catch a kiosk that stops reporting, even when no error arrives. Offline means no live heartbeat for 3 intervals (45 s).
- **No noise.** A fault must appear on consecutive live checks (default 3 × 15 s) before an incident opens. Each kiosk has at most one open incident per fault.
- **Store-wide outages.** If at least 50% of a store's kiosks (minimum 2) show the same fault within 5 minutes, the cause is probably shared (store network, POS server, payment gateway). One store incident is opened, the kiosk incidents are linked under it, and automatic kiosk actions in that store are held.
- **Correlation delay.** A kiosk can qualify for recovery about 45 s after a fault, but a second kiosk may report the same fault later. So each playbook waits before queueing a command (proposed 90 s for app crash and freeze, 30 s for the spooler), and the store rule is checked again when the delay ends.
- **AI is advisory.** The likely cause and next steps are attached for operators. They never change a decision.

---

## 4. Recover, verify and close

```mermaid
flowchart TD
    A["Fault confirmed on a kiosk"] --> B{"Kiosk online and<br/>a fix allowed?"}
    B -->|No| X["Alert a person"]
    B -->|Yes| C{"Safe to try now?"}
    C -->|No| X
    C -->|"Needs approval"| D["Ask an operator"]
    D -->|"Rejected or no answer"| X
    D -->|Approved| E{"Still needed?"}
    E -->|No| X
    E -->|Yes| F
    C -->|Yes| F["Send the fix<br/>to the kiosk"]
    F --> G{"Command genuine and<br/>fault still there?"}
    G -->|No| X
    G -->|Yes| LK{"New payments<br/>paused?"}
    LK -->|"No or unsure"| L["Keep kiosk paused,<br/>alert a person"]
    LK -->|Yes| PY{"No payment<br/>in progress?"}
    PY -->|"Payment open<br/>or can't tell"| RL["Unpause kiosk"]
    RL --> X
    PY -->|Yes| BG{"Final OK<br/>from server?"}
    BG -->|No| RL
    BG -->|Yes| H["Run the fix once"]
    H --> I{"Kiosk working<br/>again?"}
    I -->|Yes| J["Unpause kiosk,<br/>close incident"]
    I -->|No| L
    I -->|"No reply in time"| U["Result unknown,<br/>alert a person"]
    L --> X
    U --> X
    X --> N["PagerDuty, Slack or Jira,<br/>with details and AI suggestion"]
```

### Why each step is needed

| Step | What happens, in simple words | Why we need it |
|---|---|---|
| Kiosk online and a fix allowed? | The kiosk is reporting right now, and there's an approved fix for this fault | Never act on old data, or on a fault we have no safe fix for |
| Safe to try now? | No store-wide outage, not in maintenance hours, not already tried for this incident, not restarting too often | Stops restart storms and restart loops |
| Ask an operator | Some fixes (frozen app, clearing printer jobs) need a person to approve | A person can see things the system can't |
| Still needed? | After approval, the server checks the kiosk is still online and still broken | The approval may come minutes later, when the problem is already gone |
| Command genuine and fault still there? | The agent checks the command really came from StackLens, then checks the fault again | Blocks fake commands, and avoids "fixing" something that fixed itself |
| **New payments paused?** | The payment terminal stops accepting new payments, and the screen shows "temporarily unavailable". The agent notes this before pausing and confirms it worked | Without it, a customer could start paying in the seconds between our check and the restart. The note means a crashed agent still knows it paused the kiosk (§4.1) |
| **No payment in progress?** | Asked to the payment terminal, not the kiosk app | A crashed app can't tell us. Restarting during a payment can charge a customer twice or lose the order |
| **Final OK from server?** | The last question before acting, valid for a few seconds | Pausing and checking take time. If a store-wide outage was spotted meanwhile, this stops the restart |
| **Run the fix once** | One attempt only, and the result is written down on the kiosk until the server receives it | No restart loops. If the network drops right after the restart, the result isn't lost |
| Kiosk working again? | The app reports ready, or a test receipt prints | "Restarted" doesn't mean "working" |
| Unpause only when working | If the fix didn't work, the kiosk stays paused | A broken kiosk shouldn't take payments. A person returns it to service |

Technical details of each check (signing, timings, statuses) are in the plan, §3 and §5.

### 4.1 If the agent restarts while the kiosk is paused

```mermaid
flowchart TD
    A["Agent restarts"] --> B{"Did it pause the kiosk<br/>before it stopped?"}
    B -->|No| N["Carry on as normal"]
    B -->|"Yes or unsure"| D["Keep kiosk paused,<br/>alert a person"]
    D --> G["Agent checks the kiosk:<br/>app working, no payment open,<br/>fault gone"]
    G --> H{"All good, checked<br/>in the last minute?"}
    H -->|No| D
    H -->|Yes| I["Operator presses<br/>Return to service"]
    I --> J["Agent unpauses the kiosk<br/>and records it"]
```

- The agent writes a note **before** it pauses the kiosk, so even a crash at the worst moment leaves a trace.
- After a restart it never unpauses the kiosk by itself. A person with the **Return to service** permission does that, and only after a fresh check shows the kiosk is working.
- A pause set by store staff for their own reasons is never touched.

Every decision, approval and result is recorded against the incident. Operators follow the timeline in StackLens and receive alerts through PagerDuty, Slack or Jira.

### Safety guards

| Guard | What it prevents | Where it runs |
|---|---|---|
| **Pause new payments** (maintenance lock) before the payment check, confirmed | A new payment starting between the check and the restart | Agent with payment terminal or backend |
| **Independent payment source**: no restart if a payment is open or can't be verified, including approved restarts | Restarting mid-payment because a crashed app can't report its state | Agent and server policy |
| **Live, ordered signals only** for health and eligibility | A replayed backlog marking a kiosk online or counting as a current fault | Server |
| **Correlation delay** before queueing | Restarting one kiosk just before a store-wide outage is recognised | Server |
| **Store-wide hold**, cancelling queued commands | A restart storm during a shared outage | Server |
| **Server begin check as the last step**, with in-flight tracking | Acting after a hold started during the lock or payment check, or after the incident closed | Server, called by the agent |
| **Journalled, owner-tagged lock**, reconciled on agent start | A kiosk left locked, or wrongly unlocked, after an agent crash or a lost response | Agent |
| **Return to service only after a fresh validation** | A broken kiosk going back into service | Server and operator |
| **Notification outbox** with per-channel idempotency | Lost alerts, or duplicate pages after a restart | Server |
| **Re-check on the kiosk** | Acting on a stale view after long-poll or approval delays | Agent |
| **Server re-check after approval** | Sending a command to a kiosk that went offline or already recovered | Server |
| **Consecutive live failures** before acting | Restarting on a one-off blip | Server |
| **One attempt per incident**, plus circuit breaker | Restart loops | Server |
| **Signed, expiring, single-use commands** (Ed25519, 60 s, nonce) | Forged, replayed or late commands | Agent |
| **Fixed action allow-list**, no remote shell | Arbitrary code execution on kiosks | Agent |
| **Result deadline and execution journal** | A command result being lost, or a late result causing a second action | Agent and server |
| **Printer queues never cleared automatically** | Discarding pending customer receipts | Server policy |
| **AI advisory only** | An AI guess triggering an action | Server |
| **Device-key inputs only can act** | Unauthenticated sources triggering recovery | Server |

### 4.2 Notification delivery

Every notification is written to an outbox in the same transaction as the incident change, then sent and marked delivered. If StackLens restarts after the provider accepted a notification but before it recorded delivery, it retries. What the operator sees depends on the channel:

| Channel | Retry handling | Guarantee |
|---|---|---|
| In-app | Same database transaction | Exactly one |
| PagerDuty (primary operator page) | Same `dedup_key`, derived from the incident id, so PagerDuty merges it | One alert |
| Jira | Search for the incident's `stacklens-incident-<id>` label before creating | One ticket |
| Slack | Webhooks can't deduplicate; a retry is marked "(retry, may duplicate)" | At least one; at most one marked duplicate per ambiguous attempt |

---

## 5. First pilot scenario: POS app stops on an online kiosk

```mermaid
sequenceDiagram
    autonumber
    participant APP as POS app
    participant AG as Agent
    participant SL as StackLens
    participant OP as Operator

    AG->>APP: Check health every 15 s
    APP--xAG: No response
    AG->>AG: Confirm over 3 checks
    AG->>SL: Report app down
    SL->>OP: Open incident and notify
    SL->>SL: Wait briefly in case other kiosks fail too
    SL-->>AG: Restart the app
    AG->>AG: Check command is genuine and app still down
    AG->>AG: Pause new payments, confirm none in progress
    AG->>SL: Final OK?
    SL-->>AG: OK
    AG->>APP: Restart once
    AG->>APP: Check it works
    alt Working again
        AG->>AG: Unpause kiosk
        AG->>SL: Recovered
        SL->>OP: Incident closed
    else Still broken
        AG->>SL: Failed, kiosk stays paused
        SL->>OP: Alert a person
    else No reply in time
        SL->>OP: Result unknown, alert a person
    end
```

---

## 6. Scenarios and modes

| # | Scenario | Detection | Recovery | Mode in the POC |
|---|---|---|---|---|
| S1 | Kiosk app crash | Process missing on consecutive live checks | Restart the app once | **Auto**, behind all guards |
| S2 | Kiosk app freeze | Health check timeout or "not responding" | Kill and restart the app | **Approval**, behind the same guards; approval doesn't replace them |
| S3 | Network loss | Missed live heartbeats on the server | None by default (decision D2) | **Alert and escalate** |
| S4a | Print spooler failure | Spooler stopped or hung on consecutive live checks | Restart the spooler; keep the queue | **Auto**, behind all guards; passes only when a test receipt prints |
| S4b | Physical printer fault | Paper out, cover open, jam, offline or disconnected | None | **Alert** store staff |
| S4c | Stuck print jobs | Jobs failing or not progressing, spooler running | Clear stuck jobs | **Approval**; operator sees the job list first |
| S5 | CPU / memory pressure | Sustained usage above the device's own baseline | None | **Alert only**; signals measured for prediction |

---

## 7. Support tools and AI

These help people resolve incidents that recovery can't fix. None of them changes anything on a kiosk without the same guards as §4, and every AI part is off until switched on (`.env.example`).

| Feature | What it does | Plan |
|---|---|---|
| Support view and diagnostics | One view per incident: last live contact, app and screen state, printer, network, versions and the error timeline. **Refresh diagnostics** sends a signed, read-only `collect_diagnostics` command; card and personal data are removed on the kiosk | Phase 4 |
| Remote desktop (Windows kiosks) | A technician with an authenticator code opens a time-limited session to one kiosk, tied to an incident. The payment lock is held with payments idle, the tunnel is outbound from the agent through a StackLens relay, and the session is audited (D10) | Phase 4d |
| AI incident brief | The likely cause, other causes, missing evidence and the next safe check, built by rules from the evidence. Claude can rewrite it; claims that don't cite evidence are dropped | Phase 4 |
| AI investigator | Claude investigates with read-only tools (incident, timeline, diagnostics, similar incidents, manuals, tickets), tests its explanations and writes up findings with the L1 fix or the L2 case. Every step is recorded; limits on tool calls, tokens and time; kill switch for admins (D11, D12) | Phase 5a |
| Investigator proposals | It proposes one action from a fixed list. A kiosk action (restart the app or spooler, clear print jobs) waits for an admin's approval and then runs through that action's playbook with all of §4's guards, only while the kiosk shows the fault it fixes. Switched on per incident type once the D11 gate is met, or with a recorded reason | Phase 5b |
| Knowledge | Manuals (Markdown, text, Word, PDF) and resolved tickets (CSV or a Jira search) are split into passages, redacted, and searched by error code and wording; a source can be withdrawn at once. The brief and the investigator cite them, manual above approved runbook above ticket (D13) | Phase 6a, 6b |
| Drafts approved by a person | Close-out drafts (cause, action, outcome from the timeline) and new runbook versions from manuals and tickets whose fix worked. Uncited items are dropped; nothing is used until a person approves it, and edits are measured | Phase 6c |
| Hybrid search | Adds meaning-based search with embeddings, from a local model on StackLens's servers or Voyage AI, merged with full-text so exact error codes still lead | Phase 6d |

```mermaid
flowchart LR
    INC["Incident"] --> BRIEF["Brief<br/>(rules, optional Claude)"]
    INC --> INV["Investigator<br/>(Claude, read-only tools)"]
    KB[("Knowledge<br/>manuals, tickets,<br/>approved runbooks")] --> BRIEF
    KB --> INV
    BRIEF --> TECH["Technician"]
    INV --> TECH
    TECH -- "approves close-out<br/>and runbook drafts" --> KB
```

---

## 8. Decisions to confirm

| # | Decision | Proposal |
|---|---|---|
| D1 | Pilot scope | As in §6. Smaller fallback: S1 only on one kiosk |
| D2 | Offline kiosk | Detect on the server and escalate; no local network recovery in the POC |
| D3 | Independent payment source | In the POC: the mock payment service (D8). In production: payment terminal SDK status, or the POS/payment backend's open-transaction record; never card data. Without one, no restarts on real kiosks |
| D4 | Store-wide rule | At least 50% of a store's kiosks (minimum 2), same fault, within 5 minutes; correlation delay 90 s (S1, S2), 30 s (S4a) |
| D5 | Bar for early warnings | 70% precision and 10 minutes' warning, measured while alert-only |
| D6 | Maintenance lock | In the POC: the mock's owner-tagged lock. In production: payment terminal stops accepting transactions (or backend rejects them), plus a "temporarily unavailable" screen; owner-tagged, journalled, confirmed by read-back, reconciled on agent start; outside the normal path, released only by an operator after a fresh validation. Without one, recovery stays disabled |
| D7 | Notification guarantee | Outbox; PagerDuty as the primary page (deduplicates); Jira search-before-create; Slack at-least-once with marked retries; in-app exactly once |
| D8 | Payment integration for the POC | **Decided:** mock payment service for the whole POC; the customer's real integration must pass the same checks before recovery runs on real kiosks |
| D9 | Agent privileges | POC: the agent runs as LocalSystem or root. Production: a low-rights account allowed to restart only the POS app |
| D10 | Hands-on remote access | StackLens brokers remote desktop itself (phase 4d): MFA, one kiosk, payment lock, outbound tunnel, time limit, audit. No shell |
| D11 | How far the AI investigator goes | In steps: 5a read-only; 5b proposes allow-listed actions for approval; 5c acts on one L1 type at a time. Each step needs a measured gate |
| D12 | Where the investigator runs | Inside StackLens on the Messages API, so its tools, audit and transcripts stay in StackLens |
| D13 | How the AI uses manuals and tickets | Retrieval with citations, not training; nothing is fine-tuned on customer data |

Open questions (kiosk OS, kiosk app, payment terminal and its lock, access to the customer's terminal or payment sandbox, printers and job reporting, approvers, cloud or on-prem, IT approval of the agent, AI data sharing) are listed in the plan, §9.
