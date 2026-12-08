# StackLens edge agent

The kiosk agent for the kiosk self-healing POC (see `docs/kiosk-self-healing-poc-plan.md`).
It sends heartbeats, health samples and the kiosk app's errors to StackLens, reads the payment
state from the independent payment source, and runs signed recovery commands (phase 3). It only
makes outbound HTTPS requests: it asks the server for commands, the server never connects to it.

## Build

```bash
go build -o bin/stacklens-agent .
GOOS=windows GOARCH=amd64 go build -o bin/stacklens-agent.exe .
GOOS=linux GOARCH=amd64 go build -o bin/stacklens-agent-linux .
```

To run the agent's tests on a Windows machine without Go installed, build the test binary and run it
there:

```bash
GOOS=windows GOARCH=amd64 go test -c -o bin/stacklens-agent-tests.exe .
```

```bash
stacklens-agent-tests.exe -test.v
```

## Enrol and run

1. In StackLens, open **Fleet → Enrol kiosk**, pick the store and kiosk number, and copy the command.
   The token works once and expires after 24 hours.
2. On the kiosk:

   ```bash
   stacklens-agent enroll --server https://stacklens.example.com --token slk_enr_...
   stacklens-agent install
   stacklens-agent start
   ```

   `install` registers a Windows service, a systemd unit (Linux) or a launchd job (macOS) that runs
   `stacklens-agent run` and restarts it if it stops. Use `run` to try it in the foreground first.
3. `stacklens-agent status` shows the kiosk identity and how many items are waiting to be sent.

The data folder (`--data-dir`) defaults to `C:\ProgramData\StackLens\agent`, `/var/lib/stacklens-agent`
or `/Library/Application Support/StackLens/agent`. It holds:

| File | Contents |
|---|---|
| `identity.json` | Server URL, kiosk and store, device key (secret, file mode 0600), and the server's command-signing public key, pinned at enrolment |
| `buffer.db` | SQLite queue (an item is deleted only after the server confirms it saved it), the execution journal and the used command nonces |
| `agent.json` | Optional local settings (below) |

## Local settings (`agent.json`)

Values here override the server's monitoring profile.

```json
{
  "app_health_url": "http://127.0.0.1:8080/health",
  "app_log_path": "C:\\Kiosk\\logs\\app.log",
  "watched_processes": ["KioskApp.exe"],
  "printers": ["Receipt Printer"],
  "payment": { "type": "mock", "url": "http://127.0.0.1:4010", "kiosk_ref": "1234-1234-01" },
  "recovery": {
    "apps": { "kiosk-app": { "method": "service", "service": "KioskApp" } },
    "spooler": true,
    "printers": ["Receipt Printer"]
  },
  "diagnostics": true
}
```

- **App health:** ready means a 2xx answer whose JSON doesn't say `"ready": false`. The app's
  `transaction_state` is sent as extra information only; it's never used as the payment check. If the
  app also reports `screen_state` and `version`, they're sent too and shown in StackLens; nothing acts on them.
- **App log:** new lines containing error, fatal, exception, panic or critical become `app_error`
  events (at most 20 a second). Card numbers, track data, email addresses, phone numbers, PINs, CVVs
  and secrets are replaced (`[card]`, `[email]`, `[redacted]`) before the line leaves the kiosk.
  The agent follows one fixed path. It never stops the app rotating its log: on Windows it opens the
  file with delete sharing, so the app can rename or delete it while the agent reads it. After a
  rename it finishes the old file's last lines, then reads the new file from the start; truncation
  works too. What the app's log must look like is in `docs/kiosk-app-integration.md`.
- **Watched processes:** a process name (`KioskApp.exe`), or `cmd:<text>` to match part of the
  command line, for apps that run inside java, python or node, where the name alone isn't unique
  (for example `cmd:reference-kiosk/server.mjs`). A missing process is an app crash (S1).
- **Printer queue:** for the first printer, the agent counts queued jobs and how long the oldest has
  waited since the agent first saw it (`extra.print_jobs`), so StackLens can spot a stuck queue (S4c).
- **Payment source:** set only on the kiosk, because `kiosk_ref` is the kiosk's id at the payment
  source. Each sample reports the payment state (`idle`, `in_progress` or `unreachable`) and who holds
  the maintenance lock (`none`, `stacklens`, `other` or `unknown`). In the POC the source is the mock
  payment service (`services/mock-payment`); the customer's terminal or backend gets its own adapter
  later, behind the same interface (`payment.go`). Without a `payment` section, each sample says
  `extra.payment_source: "none"` instead, plus `payment_lock: "unknown"` while the journal still has a
  lock that may be held (0.5.1+). StackLens then clears a lock state of `unknown` it can no longer
  confirm, so the kiosk doesn't stay out of service; a lock read back as held stays held.

- **Recovery:** the local allow-list. Without a `recovery` section the agent refuses every command.
  See **Recovery** below.
- **Diagnostics:** `collect_diagnostics` is read-only and allowed unless this is `false`. See
  **Remote diagnostics** below.
- **Remote desktop:** off unless `agent.json` has a `remote_desktop` section. See **Remote desktop**
  below.

## Check the payment source

```bash
stacklens-agent payment-check            # read the payment state
stacklens-agent payment-check --lock     # also take, read back and release the maintenance lock
```

It prints each step and exits non-zero if one fails (for example, the lock can't be read back).
Locks are tagged `stacklens:<key id>`; a lock with another owner tag is never released.

## What it sends

Every interval (default 15 s, from the server profile): one heartbeat and one telemetry sample
(CPU, memory, disk, server reachable, app ready and response time, print spooler and printer state).
Each sample also names the top three processes by CPU and by memory (`extra.top_processes`), every
tick while the kiosk is busy (CPU ≥ 50% or memory ≥ 60%) and every fourth tick otherwise, so a
resource alert can name the likely culprit (S5).

Each item carries `event_id` (UUIDv7), `boot_id` (new each time the agent starts), `seq` (rises
across all items in that boot) and `observed_at`. Each request carries `sent_at`, so the server can
correct for the kiosk's clock.

- **Live lane:** items from the current tick. The server counts them as live health only if they
  are fresh (within 30 s) and in sequence.
- **Replay lane:** anything left over from an outage, sent oldest first after the live items.
  The server keeps these for history; they never change online status.

While offline the buffer keeps up to 50,000 items (`--max-buffer`); if it fills, the oldest
heartbeats and then the oldest telemetry are dropped first. App errors are kept.

## Recovery (phase 3)

The agent long-polls `GET /api/agent/commands`. A command can only ask for one of four compiled-in
actions, and each acts only on what `recovery` in `agent.json` names. There is no remote shell.

| Action | Allowed by | What it does |
|---|---|---|
| `restart_app` | `recovery.apps.<name>` | Restarts the kiosk app the way it's started (below) |
| `restart_spooler` | `recovery.spooler: true` | Restarts the print spooler (`Spooler`, `cups`, `org.cups.cupsd`); the queue is kept |
| `clear_print_queue` | the printer is in `recovery.printers` | Cancels the queued jobs (only after an operator approved it) |
| `release_lock` | always | Return to service: releases StackLens's maintenance lock after a fresh validation |

How `restart_app` restarts the app depends on how it's started (plan §3, D9):

| `method` | Settings | Restart |
|---|---|---|
| `service` | `service`: Windows service name, systemd unit, or full launchd target (`system/com.example.kiosk`) | `Restart-Service`, `systemctl restart`, `launchctl kickstart -k` |
| `kill` | `match`: process name or `cmd:<text>` | Ends the process; its supervisor (Shell Launcher restart-on-exit, a user-level service) starts it again |
| `process` | `match`, `start` (argv), optional `cwd`, `env`, `log` | Ends the process and starts it again, detached. For dev machines and test rigs, where nothing else supervises the app |

For each command the agent, in this order:

1. checks the Ed25519 signature against the pinned key, that the command is for this device, that it
   hasn't expired (60 s) and that its nonce was never used, and the allow-list;
2. re-runs the detection check: if the fault has gone, it skips (`fault_cleared`);
3. journals the lock request, takes the maintenance lock with its owner tag and reads it back. A lost
   reply counts as possibly held; only the read-back decides. If it can't read the lock back, it
   treats the lock as held, does nothing, and the kiosk stays out of service;
4. reads the payment state after the lock: it must be idle and read less than 5 s ago;
5. calls `begin`, the server's last check (incident still open, no store hold, nothing else in
   flight), and acts only on a go, within 5 s;
6. runs the action once, validates (fault gone, app running and ready, payment source idle, spooler
   running and a test receipt printed for printer actions), and releases the lock only if
   validation passes. If validation fails, the kiosk stays locked and the incident escalates.

If a step fails it releases the lock it took (unless it can't tell whether it holds it), doesn't act,
and reports which step failed. Results go through the same buffer as everything else, so they
survive a network drop and arrive late if they have to.

On every start, before anything else, the agent reports commands a restart interrupted (never running
them again) and any StackLens lock it may still hold (`lock_found_on_startup`). It never releases
such a lock by itself: an operator uses **Return to service** in StackLens, which works only against
a passing validation less than 60 s old. While a lock is unresolved the agent reports the kiosk as
out of service and refuses other recovery commands.

`STACKLENS_AGENT_TEST_CRASH=<point>` stops the agent at a point in the sequence (`after_receipt`,
`after_lock_request`, `after_lock_acquired`, `after_lock_held`, `after_go`) for the T14 and T23
tests. Never set it on a real kiosk.

## Remote diagnostics (phase 4)

From an incident or the kiosk page, **Refresh diagnostics** sends a signed `collect_diagnostics`
command over the same channel as recovery (60 s expiry, single-use nonce, compiled into the agent).
It's read-only: it takes no maintenance lock, doesn't call `begin`, and isn't cancelled by a store hold.
The agent runs a fixed set of checks and reports them as the command's result:

- agent version, uptime, items waiting to send and any journalled lock;
- CPU, memory, disk and whether the server is reachable;
- the app's health answer (ready, response time, screen state, transaction state, version) and the
  watched processes;
- printer and spooler state and each printer's job list (up to 20 jobs);
- the payment source's state and who holds the lock (read only);
- the last 50 lines of the app log, redacted as above, each cut to 300 characters.

The result is kept under 48 KB by dropping the oldest log lines. To refuse diagnostics on a kiosk,
set `"diagnostics": false` in `agent.json`; the request is then reported as refused.

## Remote desktop (phase 4d)

A technician can open a remote desktop session to a kiosk only through StackLens (plan decision D10),
and only if the kiosk opts in:

```json
"remote_desktop": { "target": "127.0.0.1:5900", "protocol": "vnc" }
```

`target` must be on loopback: a VNC server (or an RDP gateway, `"protocol": "rdp"`) that listens on the
kiosk only. Without this section every `open_remote_session` command is refused. For a session, the
agent takes the maintenance lock, confirms payments are idle and calls `begin`, as for a recovery. It
then connects to the target and opens an outbound tunnel to StackLens's relay, and copies bytes both
ways until either side closes or the time limit passes (at most 120 minutes; the server sets it with
`STACKLENS_REMOTE_DESKTOP_MINUTES`). Nothing listens on the store network. Afterwards it checks the
kiosk's health and releases the lock only if that passes. A kiosk with no `payment` section has no
payments to protect: from 0.5.1 the session skips the lock and payment check and goes straight to
`begin`, and the incident timeline says no payment lock was taken.

## Keys, limits and restarts (phase 4 hardening)

- **Command signing key rotation:** when an admin rotates the key (Playbooks page), the server
  publishes a handover signed by the old key. The agent checks the signature against the key it
  pinned and switches, following the chain if it missed several rotations. A handover the pinned key
  didn't sign is ignored.
- **Device key rotation:** after `STACKLENS_DEVICE_KEY_MAX_AGE_DAYS` (default 90) or when an admin
  asks (kiosk page), the agent gets a new key, saves it next to the old one, and confirms it with the
  new key. Only then does the server retire the old key. A new key that's never confirmed expires
  after 24 hours, and the old one keeps working, so a crash or lost reply can't lock the kiosk out.
  The maintenance lock's owner tag is the device UID, so rotation never orphans a lock.
- **Rate limits:** the server limits each kiosk's requests (well above normal use) and answers
  `429` with `Retry-After`; the agent keeps its items and sends them later.
- **Resource caps:** a 64 MB soft memory limit and at most two CPUs for the Go runtime. If resident
  memory stays above `STACKLENS_AGENT_MAX_RSS_MB` (default 200) for three checks a minute apart, the
  agent exits with code 3 while no command is running, and the service manager starts it again
  (systemd `Restart=always`, Windows service recovery, launchd `KeepAlive`).

