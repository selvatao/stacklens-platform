# Live checkout demo: errors in real time, fixed by auto-heal

A small checkout service on Docker that you break on purpose. StackLens sees the errors within seconds,
proposes a fix from a runbook, a person approves it, a runner next to the containers carries it out, and
StackLens confirms the error stopped.

```
checkout-app ─┐  Docker fluentd log driver   ┌────────────┐  HTTPS + slk_ token   ┌───────────┐
orders-db ────┴─────────────────────────────►│ Fluent Bit │──────────────────────►│ StackLens │
                                             └────────────┘                       │           │
heal-runner ◄──── polls for approved actions (HTTPS + slr_ token), reports back ──│           │
   └─ docker restart / empty /tmp/cache  (only on checkout-app, orders-db)        └───────────┘
```

## Set up (once)

1. In StackLens, **Admin → Integrations → Log sources**: add a source (for example "Docker – demo")
   and copy its `slk_…` token.
2. **Admin → Integrations → Auto-heal → Runners**: add `docker-desktop` and copy its `slr_…` token.
3. Save both tokens where only you can read them (never in this repo):
   ```bash
   mkdir -p ~/.stacklens-demo && chmod 700 ~/.stacklens-demo
   pbpaste > ~/.stacklens-demo/ingest-token   # with the slk_ token copied
   pbpaste > ~/.stacklens-demo/runner-token   # with the slr_ token copied
   chmod 600 ~/.stacklens-demo/*
   ```
4. **Auto-heal → Runbooks**: add these three (runner `docker-desktop`; for a demo, cooldown 1 and check after 1):

   | Name | When the error contains | From service | Action | Container | Folder |
   |---|---|---|---|---|---|
   | Disk full in checkout-app | `No space left on device` | `checkout-app` | Clear a temporary folder | `checkout-app` | `/tmp/cache` |
   | Orders DB down | `Database connection failed` | `checkout-app` | Restart container | `orders-db` | |
   | Checkout worker pool jammed | `Worker pool exhausted` | `checkout-app` | Restart container | `checkout-app` | |

5. Start it:
   ```bash
   STACKLENS_URL=https://your-stacklens.onrender.com ./start.sh
   ```

## Run the demo (about 10 minutes)

Open StackLens in two tabs: **Real-time** (or All Errors) and **Admin → Integrations → Auto-heal**.

| Step | You do | The audience sees |
|---|---|---|
| 1. Healthy | Nothing | "order saved to orders-db" every 5 s in Real-time; no errors |
| 2. Disk fills | `./break.sh disk` | `FATAL disk write failed: No space left on device` within seconds, repeat count climbing |
| 3. Proposal | Open Auto-heal | "Empty /tmp/cache in container checkout-app — Waiting for approval", linked to the error |
| 4. Approve | Click **Approve** | Runner empties the folder; orders save again; after about a minute the action shows **Fixed** |
| 5. Database down | `./break.sh db` | `Database connection failed: … orders-db:5432` → approve "Restart container orders-db" → orders resume |
| 6. Jammed service | `./break.sh stuck` | `Worker pool exhausted` → approve "Restart container checkout-app" → healthy again |
| 7. Incident | `./break.sh reset`, wait for orders to save, then `./break.sh incident` | Database errors, then 20 s later `Worker pool exhausted`. **Incidents** shows one incident with the database error marked *Started here*, Slack/email get "New incident". Approve both restarts; after 10 quiet minutes it ends |
| 8. Not everything is a runbook | Wait for a `Payment gateway timeout` (every ~2 min) | Open it, click **AI suggestion**: AI helps a person, but its commands are never run |

Points worth saying out loud:

- **Nothing runs without approval**, and runbooks can only restart a container or empty a temporary folder.
- The runner only connects **out** to StackLens; nothing connects in. It acts only on the containers it was started with.
- StackLens **checks the fix worked**. If the error keeps coming after the action, it is marked "didn't help" and escalated.
- The same StackLens also takes **AWS Lambda / CloudWatch** logs (forwarder Lambda): show a `stacklens-test` error next to the Docker ones.

## Email alerts (optional)

StackLens emails incident alerts (new, growing, ended, resolved) and auto-heal actions that didn't fix the error.
It sends through [Resend](https://resend.com)'s HTTP API, so it works on hosts that block SMTP. Set these on the
StackLens service (on Render: **Environment**), then redeploy:

| Variable | Value |
|---|---|
| `RESEND_API_KEY` | an API key from Resend |
| `ALERT_EMAIL_TO` | who gets alerts, comma-separated |
| `ALERT_EMAIL_FROM` | optional. Without it, mail comes from `onboarding@resend.dev`, which Resend only delivers to the address that owns the Resend account; verify a domain in Resend to send to anyone else |
| `STACKLENS_URL` | optional: adds a "View incident" link |

Without a key or a recipient nothing is sent; `ALERT_EMAIL=off` turns it off.

To check the settings, open **Admin → Integrations → Email** and click **Send test email**. It sends one sample alert, or says what is wrong (key not set, wrong recipient for the default sender, and so on).

## Reset and stop

```bash
./break.sh reset    # empty the cache, start orders-db, restart checkout-app
./break.sh status   # containers and checkout-app's last lines
docker rm -f checkout-app orders-db fluent-bit heal-runner   # remove the demo
```

`orders-db` is a throwaway Postgres with no password, reachable only inside the `stacklens-demo` Docker network.
