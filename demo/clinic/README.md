# Clinic check-in demo

A small, realistic healthcare stack for showing StackLens: five services that really call each other, a Postgres billing database, Fluent Bit shipping every container's logs to StackLens, and the auto-heal runner.

```
Front desk (2 reception desks)
        │  one check-in every 5 s
        ▼
   Check-in API ──────────────┬──────────────────────┐
        │                     │                      │
        ▼                     ▼                      ▼
  Appointments      Insurance verification       Billing ──▶ Billing database
                                                (billing-service)   (billing-db)
```

Every check-in gets one request ID, such as `CHK-20417`, and every service starts its log lines with it. Type the ID into the Real-time filter to follow one check-in across all five services. All data is synthetic: encounter numbers (`E-20417`), never patient details.

## Run it

```bash
STACKLENS_URL=https://your-stacklens.onrender.com ./start.sh
```

Tokens come from `STACKLENS_INGEST_TOKEN` and `STACKLENS_RUNNER_TOKEN`, or from `~/.stacklens-demo/ingest-token` and `~/.stacklens-demo/runner-token`. They are never printed. `start.sh` stops the older live-checkout demo's app containers if they are running, because both kits use the names `fluent-bit` and `heal-runner`.

## Break it

| Command | What happens | What StackLens shows | Fix |
| --- | --- | --- | --- |
| `./break.sh db` | billing-db stops | billing-service: "Database connection failed"; checkin-api: "billing-service unavailable" | Restart billing-db |
| `./break.sh jam` | billing-service's worker pool jams | billing-service: "Worker pool exhausted" | Restart billing-service |
| `./break.sh outage` | db, then jam 20 s later | One incident across both services, database first | Both, in that order |
| `./break.sh payer` | The insurance payer becomes slow (run again to undo) | checkin-api: "insurance-verification timed out" | None on our side: no runbook, on purpose |
| `./break.sh reset` | Puts everything right by hand | | |
| `./break.sh status` | Container states and the last check-ins | | |

The outage has a built-in false recovery: once the workers jam, requests stop reaching the database, so the database error goes quiet while check-ins still fail. Restarting billing-db alone does not bring check-ins back.

## Set up StackLens once

- **Log source:** a `fluentbit` source; its token goes in `~/.stacklens-demo/ingest-token`.
- **Auto-heal runbooks** (Admin → Integrations → Auto-heal), both with service `billing-service`:
  - "Database connection failed" → restart container `billing-db`
  - "Worker pool exhausted" → restart container `billing-service`
- The runner is allowed to act on `billing-service` and `billing-db` only.

The demo script is in [clinic-demo.md](clinic-demo.md). For quick step-by-step presenting, use [manual-demo.md](manual-demo.md).
