# Deploy StackLens on Render

StackLens runs on Render as one Node web service with a Render Postgres database, described in
[`render.yaml`](../render.yaml). It gives StackLens a fixed public address
(`https://<name>.onrender.com`), so kiosks on any network can reach it: the agent only makes
outbound requests.

What isn't deployed:

- **The embedding service** (`services/python`, port 8006). Its model needs more memory than small
  plans give. Knowledge search falls back to keyword matching without it.
- **Remote desktop.** Its tunnel may not pass through Render's proxy; leave it off.

## Before you start

- **Render plans.** `render.yaml` uses the free plans, which suit a short demo only:
  - a free web service sleeps after 15 minutes without requests. A connected agent's heartbeats
    keep it awake, but the first request after a quiet spell takes up to a minute;
  - a free database is deleted after 30 days.

  Change `plan` to `starter` (web) and `basic-256mb` (database) to keep it running.
- **One instance only.** Rate limits and the remote desktop relay keep state in memory.
- **Files aren't kept.** Uploaded log files are lost on each redeploy unless you add a persistent
  disk. Kiosk data lives in Postgres and isn't affected.
- **It's on the internet.** Anyone can open the sign-in page and register an account. New accounts
  get the ordinary `user` role, not admin, but can see the kiosk pages. Use a long, unique admin
  password.

## 1. Create the services

1. In Render, choose **New → Blueprint**, connect this repository and pick the branch to deploy.
2. Render reads `render.yaml` and asks for the values marked `sync: false`:
   - `STACKLENS_ADMIN_USERNAME`, `STACKLENS_ADMIN_EMAIL`, `STACKLENS_ADMIN_PASSWORD`: the first
     admin, created on first start (password of 12 characters or more). Nothing is created once any
     admin exists, so later changes to these values don't change the account;
   - `STACKLENS_PUBLIC_URL`: the service's address, `https://<name>.onrender.com`. You can fill it
     in after the first deploy.
3. Create the Blueprint. Render creates the database first, then builds the web service.

The first deploy fails or starts without tables until step 2 is done: that's expected.

## 2. Create the tables (once, on the new database)

The base tables (users, stores, kiosks and the rest) come from the Drizzle schema. On the empty
database, push them once from your own machine:

1. In Render, open the database and copy its **External Database URL**. Under **Access Control**,
   allow your current IP address if it isn't allowed yet.
2. From the repository root:

   ```bash
   DATABASE_URL="<external database url>?sslmode=require" pnpm exec drizzle-kit push --force
   ```

   Render's external connections need TLS, hence `?sslmode=require` at the end of the URL.

   `--force` approves every statement without asking. That's safe only on an **empty** database:
   never run it against a database that has data, because it also approves dropping columns and
   tables that aren't in the schema.
3. In Render, open the web service and choose **Manual Deploy → Deploy latest commit**. (Without
   the tables the first deploy times out with "no open ports detected", so there's no running
   service to restart.) On start, StackLens adds the kiosk tables and creates the first admin. Its log shows
   `✅ Database tables initialized` and `👤 [Admin] Created the first admin`.

## 3. Check it

- `https://<name>.onrender.com/health` returns `{"status":"ok"}`.
- Sign in with the admin account and open **Fleet**.

## 4. Connect a kiosk

The new database has no stores or kiosks, so kiosks enrol again:

1. **Add Store & Kiosk**: add the store (for example `WIN`).
2. **Fleet → Enrol kiosk**: pick the store and kiosk number, and copy the command. Replace its
   server with the Render address:

   ```bash
   stacklens-agent.exe enroll --server https://<name>.onrender.com --token <token>
   ```

   Enrolling again replaces the kiosk's identity (`identity.json`); `agent.json` and the local
   buffer stay as they are.
3. Run the agent (`stacklens-agent.exe run`). The kiosk appears online in **Fleet** within about
   15 s.
4. Set up the playbooks again on the **Playbooks** page. For a kiosk with no payment source, turn
   off the payment lock on the app restart playbooks, and allow enough validation time for the app
   to restart (for example 180 s for a Docker compose restart).

If the kiosk's network allows internet access only through a proxy, set `HTTPS_PROXY` in the
console before running the agent.

## Moving existing data instead

To keep the kiosks, incidents and history from another StackLens database, copy it into the new
database instead of step 2, then skip step 4's enrolment and change only `"server"` in each
kiosk's `identity.json`:

```bash
pg_dump --no-owner --no-acl -Fc "<old database url>" -f stacklens.dump
pg_restore --no-owner --no-acl -d "<external database url>" stacklens.dump
```

The dump holds users' password hashes, device keys and kiosk data: keep it private and delete it
afterwards.
