# Run the clinic demo by hand

Quick steps for presenting from this Mac. The full dialogue is in [clinic-demo.md](clinic-demo.md); the kit itself is described in [README.md](README.md).

## 1. Before the audience arrives (about 10 minutes)

1. **Start Docker Desktop** and wait until it says it's running.
2. **Wake StackLens:** open https://stacklens-0seu.onrender.com and sign in. The free plan sleeps, so the first load can take about a minute.
3. **Start the clinic services:**
   ```bash
   cd ~/Documents/Stacklens/demo/clinic
   ```
   ```bash
   STACKLENS_URL=https://stacklens-0seu.onrender.com ./start.sh
   ```
   Tokens are read from `~/.stacklens-demo/` and never printed. It also stops the old checkout demo if it's running.
4. **Check it's up:**
   ```bash
   ./break.sh status
   ```
   All eight containers should say **Up**, and the last lines should end in "confirmation shown".
5. **Turn auto-heal on:** **Admin → Integrations → Auto-heal**, then switch it on. On the same page, check:
   - The runner **docker-desktop** shows as online.
   - **Billing DB down** and **Billing workers jammed** are enabled.
6. **Optional:** rename the log source to look clinical. Under **Admin → Integrations → Log sources**, rename **Docker-demo** to **Clinic-services**. Do it before the demo, because errors keep the source name they arrived with.
7. **Arrange the screen:**
   - Browser on **Real-time**, with the Docker-demo (or Clinic-services) source selected and healthy check-ins flowing.
   - Terminal beside it, in `demo/clinic`.
   - Slack or the inbox in another tab, if you want to show the alert.

## 2. Run the demo

1. **Start the fault quietly, just before you begin:**
   ```bash
   ./break.sh outage
   ```
   This stops billing-db at once and jams billing's workers 20 s later. Wait about 10 seconds.
2. **The call:** Maya says the co-pay screen went blank and asks whether she can try again. Sam tells her to hold off, and asks whether it's just one patient.
3. **The service map:** show the README diagram and explain the five services.
4. **Real-time:** check-ins are still arriving but ending in red lines.
5. **Follow one failed check-in:**
   - Copy a `CHK-…` ID from a red line, or get the newest one:
     ```bash
     docker logs front-desk 2>&1 | grep "no confirmation" | tail -1
     ```
   - Type the ID into the Real-time filter box.
   - Walk through the trail: appointments confirmed, insurance verified, billing rejected it, the check-in failed.
   - Read the timestamps rather than the row order, because lines arrive in batches per service.
6. **All Errors** (newest at the top). Point out three errors:
   - check-in API: "billing-service unavailable"
   - billing: "Worker pool exhausted"
   - billing: "Database connection failed", which started first and has stopped growing.
7. **Open the database error** with the eye icon on its row. Read out `billing-db:5432`. Then make the key point: the error went quiet, but quiet doesn't mean fixed.
8. **Check the database container:**
   ```bash
   ./break.sh status
   ```
   billing-db shows **Exited**.
9. **Open the incident:** in the error details, click **Part of incident #…**. Show the timeline, which starts with the database. Show the alert if you like.
10. **Maya's update:** it's the shared billing system, so she should use paper co-pay slips and not retry any cards.
11. **First fix:**
    - Go to **All Errors**, click the robot icon on the database row, and find the **Auto-heal** card. Opening this window doesn't run AI.
    - Click **Approve** on "Restart container billing-db".
    - Run `./break.sh status`: billing-db is **Up**.
12. **The false recovery:** ask the room, "Would you call reception now?" Then show **Real-time**: check-ins still fail, because the workers are still jammed.
13. **Second fix:** click the robot icon on **Worker pool exhausted** and approve "Restart container billing-service".
14. **Proof:**
    - On **Real-time**, filter by the ID of a check-in after the restart. It shows "confirmation shown" and "co-pay recorded" under one ID.
    - **System Status: Degraded** is a one-minute average, so it catches up shortly.
15. **Fixes checked:** about a minute later, the incident page shows both fixes as **Fixed**.
16. **The call back:** Maya confirms check-ins work. To give billing the list of affected check-ins:
    ```bash
    docker logs --since 15m front-desk 2>&1 | grep "no confirmation" | grep -o "CHK-[0-9]*" | sort -u
    ```
17. **Close the incident:** on the incident page, fill in **What fixed it?** and click **Resolve incident**.

## 3. If something goes wrong

| Problem | What to do |
| --- | --- |
| No fix proposed | Check the auto-heal switch and the runner. The cooldown is 1 minute, so wait and refresh. |
| You need to recover fast | `./break.sh reset`, then say plainly that you restored it by hand. |
| No new lines on Real-time | Clear the filter, then run `./break.sh status` and check that fluent-bit is Up. |
| You want a second run | Resolve the first incident, run `./break.sh reset`, and wait 1 minute. |
| You want an extra scene | `./break.sh payer` makes the insurer slow, with no fix on our side. Run it again to undo. |

## 4. After the demo

1. Resolve any open incident with a note such as "Demo run, synthetic data, no patient impact."
2. Put the kit right and stop the containers:
   ```bash
   ./break.sh reset
   ```
   ```bash
   docker stop heal-runner front-desk checkin-api appointments insurance-verification billing-service billing-db fluent-bit
   ```
3. Turn the auto-heal switch back off, and rename the source back to **Docker-demo** if you changed it.
4. Let the Slack channel know the alerts were a test.

**Rehearse once first.** A rehearsal opens a real incident and sends real alerts. Resolve it afterwards and wait a minute before the real run, or no fix will be proposed.
