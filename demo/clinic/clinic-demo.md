# "Can I try it one more time?"

A customer demo of StackLens, told as one call from a clinic's reception desk. It runs on the clinic kit in this folder: five check-in services, a billing database, and real faults. Take it at whatever pace the room wants.

**Cast**
- **Maya**, reception. Played by a partner, or read aloud.
- **Sam**, the on-call engineer. That's you, at the keyboard.
- **Presenter** lines are you stepping out of the story.

**What's real:** the services really call each other, the co-pays really go into Postgres, and the faults really happen in the running containers. Patients, encounters and payments are synthetic.

---

## Before the call (off stage)

1. Real-time is open with the **Clinic-services** source selected and healthy check-ins flowing.
2. In the terminal, run `./break.sh outage`. It stops billing-db straight away and jams billing's workers 20 seconds later.
3. Wait a few seconds, then take the call.

---

## 1. The call

**Maya** "Sam, sorry, it's Maya at reception. I've got six people waiting, and the co-pay screen just went blank again. Can I try it one more time?"

**Sam** "Hang on, Maya. Let's not charge anyone twice. Is it just this one patient?"

**Maya** "No. The last few patients, all the same. Appointment's fine, insurance is fine, then nothing."

**Sam** "Okay, that helps. Give me a minute. I'm looking now."

> Maya's answer is the first piece of diagnosis: every patient failing at the same point means a shared system, not one card or one patient.

## 2. What's behind the screen

**Presenter** Show the service map (README diagram or slide). "Every check-in passes through five services: the front desk, the check-in API, appointments, insurance verification, and billing, which saves the co-pay in the billing database. All of them send their logs to StackLens."

## 3. Follow one failed check-in

**Navigate** Real-time, source **Clinic-services**.

**Sam** "Check-ins are still arriving, but they're ending in red, and the desk isn't getting a confirmation."

**Navigate** Copy a request ID from a red line, for example `CHK-20931`, and type it into the filter box.

**Sam** "Every check-in carries one request ID through every service. Let's follow a failed one. Appointments confirmed it. Insurance verified it. Then billing turned it away: all eight of its workers are busy. So the check-in API gave up, and the desk saw a blank screen."

> Read the timestamps, not the row order: lines arrive in batches per service.

## 4. Work backwards

**Navigate** All Errors. Newest errors are at the top.

**Sam** "The check-in API can't get through to billing. Billing's workers are exhausted. And a billing database error, which started first, and has already stopped growing."

**Navigate** Eye icon on the **billing-db:5432** row.

**Sam** "Billing couldn't reach its database: billing-db, on port 5432."

**Presenter** "Worth a pause. That database error went quiet on its own. Does that mean the database is back? No. Once billing's workers jammed, requests stopped reaching the database, so there was nothing left to fail. Quiet doesn't mean fixed."

**Terminal** `./break.sh status` → billing-db **Exited**.

**Navigate** In the error details, click **Part of incident #…**.

**Sam** "StackLens grouped these errors into one incident, across both services, and alerted the team once. The timeline starts with the database."

**Presenter** "The order doesn't prove the cause, but it tells you where to start."

## 5. The update

**Maya** "Sam? Any news? The line's nearly out the door."

**Sam** "It's the shared billing system, not your desk. Switch to the paper co-pay slip for now, and please don't retry any cards. I'll call you straight back."

## 6. The fix that isn't enough

**Navigate** All Errors → robot icon on the **billing-db:5432** row → **Auto-heal** card. (Opening this window doesn't run AI.)

**Sam** "A runbook matches this error, so StackLens proposes restarting billing-db. Nothing runs until someone approves it. The target's right. Approve."

**Terminal** `./break.sh status` → billing-db **Up**.

**Sam** "So. Would you call reception now?" *Wait. Let the room answer.*

**Navigate** Real-time: still red.

**Presenter** "Not yet. The database is fine, but billing's workers are still jammed, so requests never reach it. In a minute, StackLens will mark the database fix as fixed, because its error stopped. That's true. It just doesn't mean patients can pay."

## 7. Proof, not quiet

**Navigate** All Errors → robot icon on **Worker pool exhausted** → **Approve** "Restart container billing-service".

**Navigate** Real-time. Filter by the ID of the first check-in after the restart.

**Sam** "A new check-in: confirmed at the desk, co-pay recorded in the billing database, with the same request ID all the way through."

**Presenter** Point at **System Status: Degraded**. "That's an average over the last minute, which still includes the failures. What matters to Maya is that new check-ins complete. The average catches up within a minute."

**Navigate** The incident page: both fixes show **Fixed** about a minute later.

## 8. The call back

**Sam** "Maya, check-ins are going through again. Can you try your next patient?"

**Maya** "Yes! The confirmation's up. But what about the people who were stuck earlier?"

**Sam** "Every failed check-in has a request ID, so I can give billing the exact list to reconcile. Nobody pays twice."

> Get the list from the front desk's "no confirmation" lines: `docker logs front-desk | grep "no confirmation"`.

## 9. Close it properly

**Navigate** The incident → **What fixed it?** → write the note → **Resolve incident**. Resolving the incident resolves every error in it, and each one gets the note.

**Presenter** "One call from reception. Five services. A false recovery, caught. Two approved fixes, check-ins restored, and an exact list of the check-ins billing needs to reconcile."

---

## Questions to expect

- **Patient data:** the kit logs encounter numbers only. StackLens masks tokens, secrets, emails and card numbers, but not names, dates of birth or record numbers, so those must stay out of logs at the source.
- **Does AI run on its own?** Only if an admin sets a daily budget (`AUTO_ANALYZE_PER_DAY`). Otherwise only on a click.
- **What can auto-heal do?** Restart a container or empty a folder, only for containers on the runner's allow list, after a person approves. The slow-payer fault (`./break.sh payer`) has no runbook on purpose: restarting our services can't speed up an insurer.

## After the demo

- Resolve any incident from the run, then `./break.sh reset`.
- Stop the containers: `docker stop heal-runner front-desk checkin-api appointments insurance-verification billing-service billing-db fluent-bit`.
- Turn the auto-heal switch back off if it was off before.
