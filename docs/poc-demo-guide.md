# Kiosk self-healing POC: demo guide

How to demo the POC with one Windows machine as the kiosk and everything else on a Mac (or any
machine that runs StackLens). The plan, gates and test cases are in
[kiosk-self-healing-poc-plan.md](kiosk-self-healing-poc-plan.md); what a kiosk app must provide is in
[kiosk-app-integration.md](kiosk-app-integration.md).

This setup hasn't been rehearsed on Windows yet. Steps marked **try first** need a dry run before
the day.

## Setup

| Machine | Runs |
|---|---|
| **Server machine** (`<server-ip>`) | StackLens (port 4001), the mock payment service (4010, standing in for the payment terminal), a network proxy (4401) for the network-cut demo, and the browser you present from |
| **Windows kiosk** (`<kiosk-ip>`) | The edge agent (Windows service), the reference kiosk app (Node 18 or later), the fault kit, and optionally TightVNC for remote desktop |

The mock payment service runs on the server machine on purpose: a payment backend is a separate
system, so it keeps reporting an open payment when the kiosk app crashes. Both machines must be on
the same network. Replace `<server-ip>` and `<kiosk-ip>` with their addresses.

## 1. Prepare the server machine

1. Start StackLens (`pnpm run build`, then `node dist/index.js` with `.env` loaded). It listens on all
   interfaces (`BIND_HOST`, default `0.0.0.0`). In `.env`:
   - `STACKLENS_PUBLIC_URL=http://<server-ip>:4001`, so links in alerts work from other machines;
   - `STACKLENS_REMOTE_DESKTOP=on` if you'll show remote desktop;
   - `STACKLENS_INGEST_KEY` set, for the reference app's events.
2. Start the mock payment service so the kiosk can reach it:

   ```bash
   MOCK_PAYMENT_HOST=0.0.0.0 MOCK_PAYMENT_PORT=4010 node services/mock-payment/server.mjs
   ```

   Its status page, `http://<server-ip>:4010/`, shows the maintenance lock and open payments live.
   Keep it on screen during the demo.
3. Start the network proxy that lets the fault kit cut the kiosk's connection:

   ```bash
   node services/fault-kit/inject.mjs net-proxy --listen 4401 --target 127.0.0.1:4001
   ```

4. Build the Windows agent and its tests (`services/edge-agent/README.md`), and copy
   `stacklens-agent.exe`, `stacklens-agent-tests.exe` and the `services/reference-kiosk` and
   `services/fault-kit` folders to the kiosk, for example to `C:\Kiosk\`.
5. In StackLens, add a demo store (for example `DEMO`) with kiosk `DEMO-W1`, then
   **Fleet → Enrol kiosk** and copy the token.

## 2. Prepare the Windows kiosk (as Administrator)

1. Run the agent's tests once; they have never run on Windows:

   ```bash
   C:\Kiosk\stacklens-agent-tests.exe -test.v
   ```

2. Install Node 18 or later, then start the reference kiosk app in PowerShell, from `C:\Kiosk` (it
   writes its process id to `data\reference-kiosk-4002.pid` there):

   ```powershell
   $env:STORE_NUMBER="DEMO"; $env:KIOSK_NUMBER="DEMO-W1"
   $env:STACKLENS_URL="http://<server-ip>:4001"; $env:STACKLENS_INGEST_KEY="<ingest key>"
   $env:PAYMENT_URL="http://<server-ip>:4010"
   $env:LOG_FILE="C:\Kiosk\logs\pos-application.log"
   cd C:\Kiosk
   node C:\Kiosk\reference-kiosk\server.mjs
   ```

   Open `http://127.0.0.1:4002` in a full-screen browser: that's the kiosk screen.
3. Enrol the agent through the proxy. The command StackLens shows uses the address you browsed from,
   so replace it with the proxy's:

   ```bash
   C:\Kiosk\stacklens-agent.exe enroll --server http://<server-ip>:4401 --token slk_enr_...
   ```

4. Create `C:\ProgramData\StackLens\agent\agent.json`:

   ```json
   {
     "app_health_url": "http://127.0.0.1:4002/health",
     "app_log_path": "C:\\Kiosk\\logs\\pos-application.log",
     "watched_processes": ["cmd:reference-kiosk"],
     "payment": { "type": "mock", "url": "http://<server-ip>:4010", "kiosk_ref": "DEMO-DEMO-W1" },
     "recovery": {
       "apps": {
         "kiosk-app": {
           "method": "process",
           "match": "cmd:reference-kiosk",
           "start": ["C:\\Program Files\\nodejs\\node.exe", "C:\\Kiosk\\reference-kiosk\\server.mjs"],
           "cwd": "C:\\Kiosk",
           "env": {
             "STORE_NUMBER": "DEMO",
             "KIOSK_NUMBER": "DEMO-W1",
             "STACKLENS_URL": "http://<server-ip>:4001",
             "STACKLENS_INGEST_KEY": "<ingest key>",
             "PAYMENT_URL": "http://<server-ip>:4010",
             "LOG_FILE": "C:\\Kiosk\\logs\\pos-application.log"
           }
         }
       }
     },
     "diagnostics": true,
     "remote_desktop": { "target": "127.0.0.1:5900", "protocol": "vnc" }
   }
   ```

   - `cmd:reference-kiosk` rather than `cmd:reference-kiosk/server.mjs`, because Windows paths use
     backslashes.
   - `kiosk_ref` must match the reference app's payment id, `<store>-<kiosk>` by default.
   - `process` is the simplest restart method for a demo: the agent ends the app and starts it again.
     Running the app as a Windows service (with NSSM or WinSW) and using `"method": "service"` is
     closer to production (plan D9).
   - Leave out `remote_desktop` if you won't show it.
5. Run `stacklens-agent run` in the foreground and check the kiosk turns online in **Fleet**. Then stop
   it and install the service:

   ```bash
   C:\Kiosk\stacklens-agent.exe install
   C:\Kiosk\stacklens-agent.exe start
   C:\Kiosk\stacklens-agent.exe status
   ```

6. Allow outbound connections from the kiosk to the server on ports 4001, 4401 and 4010 if Windows
   Firewall or the network blocks them.
7. Optional, for remote desktop: install TightVNC as a service with a password, listening on loopback
   only (port 5900), and enrol an authenticator app for your StackLens user from an incident's
   **Remote desktop** panel.

### Variant: your own React app (Vite dev server) instead of the reference app

The agent can restart a React app served by Vite on the kiosk (for example `http://localhost:5173`).
What it restarts is the **Vite dev server process**, not the page in the browser. A Vite page
reconnects and reloads by itself when its dev server comes back, so the kiosk screen recovers too
(standard Vite behaviour; not yet tried with the agent).

`agent.json` (paths are examples):

```json
{
  "app_health_url": "http://127.0.0.1:5173/",
  "watched_processes": ["cmd:vite"],
  "payment": { "type": "mock", "url": "http://<server-ip>:4010", "kiosk_ref": "DEMO-DEMO-W1" },
  "recovery": {
    "apps": {
      "kiosk-app": {
        "method": "process",
        "match": "cmd:vite",
        "start": ["C:\\Program Files\\nodejs\\node.exe", "node_modules\\vite\\bin\\vite.js",
                  "--host", "127.0.0.1", "--port", "5173", "--strictPort"],
        "cwd": "C:\\Kiosk\\my-react-app",
        "log": "C:\\Kiosk\\logs\\vite.log"
      }
    }
  },
  "diagnostics": true
}
```

Start the app the same way the agent will (`node node_modules\vite\bin\vite.js --host 127.0.0.1 --port 5173 --strictPort`
from the project folder) and open `http://127.0.0.1:5173` in the kiosk browser.

- **Bind Vite to `127.0.0.1`.** By default Vite listens on `localhost`, which on Windows may be the
  IPv6 address `::1` only; the agent's health check to `127.0.0.1` would then fail and report a
  freeze. `--strictPort` stops a restart from moving to 5174.
- **Start `node.exe` with `vite.js`, not `npm run dev`.** Starting `npm.cmd` from a service is
  unreliable, and npm adds a parent process the match may miss.
- **`match` must be unique to this app.** If more than one Vite project runs on the kiosk, match on
  the project folder name instead of `vite`.
- **Keep the `payment` section** even if the React app takes no payments. Every restart needs the
  maintenance lock and the payment check; without a payment source the agent skips the restart
  (`payment_source_not_configured`). The mock reports idle.
- **Readiness:** any 2xx answer counts as ready, so Vite's `200` on `/` is enough. A `/health`
  endpoint with `ready`, `transaction_state`, `screen_state` and `version` is better
  (`kiosk-app-integration.md`).
- **Session:** as a Windows service the agent runs as LocalSystem, so the Vite it starts runs as
  SYSTEM with no window; SYSTEM needs read access to the project folder. For a demo you can instead
  run `stacklens-agent run` in a console as the kiosk user.

**What changes in the demo script.** The React app has none of the reference app's debug switches, so:

| Scenario | How |
|---|---|
| S1 crash | On the kiosk: `Get-CimInstance Win32_Process \| ? CommandLine -like '*vite*' \| % { Stop-Process -Id $_.ProcessId -Force }` |
| S2 freeze | Not available: there's no hang switch, and suspending a process isn't supported on Windows by the fault kit. Leave it out, or add a debug route to the app |
| Payment safeguard | Start a payment on the mock directly, then crash the app: `curl -X POST http://<server-ip>:4010/v1/kiosks/DEMO-DEMO-W1/payments -H "Content-Type: application/json" -d "{\"amount_cents\": 500, \"timeout_ms\": 120000}"` |
| App error | Only if the app writes errors to a log file the agent follows (`app_log_path`) or posts them to StackLens |
| S3, diagnostics, store-wide, remote desktop, reports | As in the main script |

**What the agent can't see.** A crash inside the page (React throws, the screen goes blank) leaves
Vite answering `200`, so nothing is detected unless the app reports its errors or state. A browser
crash isn't detected or restarted either: restarting a browser on the user's screen from a service
needs a scheduled task running as that user (plan §3, D9), which isn't built.

**In production** a kiosk wouldn't run a dev server: it would serve the built bundle from a service
(IIS, or a small Node server installed as a Windows service) and show it in a kiosk-mode browser.
The agent would then restart that service with `"method": "service"`.

## 3. Before you present

- **Live recovery for the demo.** Every playbook ships in dry run. On the **Playbooks** page switch the
  S1 playbook (app crash) to live, and keep S2 (freeze) on approval. Switch them back to dry run
  afterwards. The Stage B gate isn't signed off for real kiosks (plan §6), so say that this is a demo
  setting.
- **Optional AI brief.** With your own `ANTHROPIC_API_KEY` and `STACKLENS_BRIEF_AI` set, Claude rewrites
  the brief. Without it, the rules brief still works. Only use demo data.
- **Optional second kiosk.** A second kiosk in the same store (for example the reference app and agent
  on the server machine, enrolled as `DEMO-02`) lets you show the store-wide hold.
- Keep the mock payment status page and `stacklens-agent status` on the kiosk visible.

## 4. Demo script (about 20 minutes)

Run the fault kit **on the kiosk** (PowerShell, from `C:\Kiosk`), because `s1` kills the app's process
locally: `node fault-kit\inject.mjs <command> --payment http://<server-ip>:4010`, and for `s1` add
`--pidfile data\reference-kiosk-4002.pid`. Run `s3` **on the server machine**, because it cuts the
proxy there. Each command prints what it did.

| # | Show | How | What the audience sees |
|---|---|---|---|
| 1 | Enrolment and live health | **Fleet**, then the kiosk page | Online, live CPU, memory and app readiness, the heartbeat feed |
| 2 | **S1 crash, automatic recovery** | `s1 --pidfile data\reference-kiosk-4002.pid` | An incident within about 45 s; after the 90 s correlation delay the recovery trail shows the lock taken, payment idle, `begin`, the restart, validation, the lock released and the incident resolved. The mock payment page shows the lock come and go |
| 3 | **Payment safeguard** | `payment-hold --seconds 120`, then `s1` | No restart while the payment is open; it retries for 2 minutes, then escalates |
| 4 | **S2 freeze, with approval** | `s2 --seconds 300` | An approval request in the inbox; approve it and the restart runs behind the same safeguards |
| 5 | **App error to alert** | `app-error --scenario fatal-crash` | An `app_error` on the right kiosk, card data redacted, with the brief attached |
| 6 | **Network cut** | `s3 --seconds 120`, on the server machine | Offline within 60 s and escalated; on reconnect the buffered events arrive once, marked replayed, and the kiosk is online only after a live heartbeat |
| 7 | **Diagnostics and the brief** | **Refresh diagnostics** on an incident | A fresh snapshot within 30 s, nothing changed on the kiosk; the brief's likely cause cites its evidence |
| 8 | **Store-wide outage** (needs a second kiosk) | Crash both kiosks within a minute | One store incident; automatic restarts held |
| 9 | Remote desktop (optional) | **Remote desktop** on an open incident, with an authenticator code | The kiosk screen in the browser; payments paused for the session; the lock released after a health check |
| 10 | Reports | **Kiosk analytics** | The recovery funnel, the safety counters at 0, MTTR |

## 5. After the demo

- Switch the playbooks back to dry run.
- `node services/fault-kit/inject.mjs payment-fault --reset` on the server machine clears the mock's
  fault switches.
- If a kiosk was left out of service, use **Return to service** on the kiosk page.
- To remove the kiosk: `stacklens-agent stop`, `stacklens-agent uninstall`, and revoke it in StackLens.

## Risks to try first

- **Printer scenarios (S4a–S4c)** need a printer that reports finished jobs. On Windows the agent counts
  a test receipt as printed when the printer's queue empties. A real receipt printer is safest; a
  "Generic / Text Only" printer may work but is untested. Otherwise leave printing out of the demo.
- **The restarted app has no window.** With the agent running as a service, an app it restarts runs in
  the service session. The kiosk screen still works because it's a web page in the browser; check it.
- **S2 freeze detection** relies on the app's health check timing out, which the `hang` switch does.
- **Rehearse the whole script once** on the real network before the day.
