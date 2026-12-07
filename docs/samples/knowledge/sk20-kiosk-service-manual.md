# SK-20 Self-Order Kiosk — Service Manual

Document SK20-SM, revision C, March 2026. Fictional sample for StackLens testing.

## 1. About this manual

This manual is for store staff (level 1) and field technicians (level 2) who look after SK-20 kiosks.
Each fault section says who may do each step. Steps marked **Technician** need the service key and
training.

### 1.1 Safety

- Switch the kiosk off at the rear switch before opening the cabinet. The power supply stays live
  while the mains cable is plugged in.
- Never open the cabinet or restart anything while a customer is paying. Wait until the payment
  terminal shows its idle screen.
- Never write down, photograph or log card numbers, PINs or receipts that show card details.

## 2. Kiosk overview

### 2.1 Components

| Part | Model | Connection | Notes |
|---|---|---|---|
| Kiosk PC | SK-20 board, Windows 11 IoT Enterprise | — | Runs the kiosk app as the Windows service `KioskApp` |
| Touch screen | 27-inch, projected capacitive | USB + HDMI | — |
| Payment terminal | TP-7 | USB | See the TP-7 Payment Terminal Quick Guide |
| Receipt printer | RP-80, 80 mm thermal | USB | Windows queue name `Receipt Printer` |
| Barcode scanner | BS-2 | USB (rear port) | Used for coupons and loyalty cards |
| Local order database | — | — | Windows service `KioskOrderDB`; holds orders until they reach the store server |

### 2.2 Status light bar

The light bar above the screen shows the kiosk's state:

| Colour | Meaning |
|---|---|
| Steady white | Ready for customers |
| Pulsing blue | Customer session in progress |
| Steady amber | Out of service: the kiosk refuses new orders (maintenance or a fault) |
| Flashing amber | Software update in progress. Don't switch off |
| Red | Fault that needs a person. The screen shows the error code |
| Off | No power, or the kiosk PC isn't running |

### 2.3 Service menu

Hold the top-left corner of the screen for 5 seconds and enter the technician PIN. The service menu
shows the app version, the last 50 log lines, the printer and terminal state, and a **Restart app**
button. Store staff don't have the PIN.

## 3. Kiosk app

### 3.1 Error codes

The kiosk app writes these codes to its log (`C:\Kiosk\logs\app.log`) and shows them on the red
error screen.

| Code | Meaning | First step | Section |
|---|---|---|---|
| `APP_FATAL` | The app stopped after an unhandled error | Let it restart; check for a repeat | 3.2 |
| `DB_CONN` | The app can't reach its local order database | Check the `KioskOrderDB` service and disk space | 3.4 |
| `MISSING_PRICE` | An item on the menu has no price | Back office: re-publish the menu | 3.5 |
| `TAX_SVC_503` | The tax service didn't answer | Check other kiosks; usually a central outage | 3.5 |
| `INV_SYNC` | Inventory sync with the store server failed | Wait for the next sync | 3.6 |
| `AUTH_EXPIRED` | A staff override failed: the session token expired | Check the kiosk clock | 3.7 |
| `MEM_WARN` | The app is using more than 85% of its memory | Plan a restart in a quiet period | 3.8 |
| `ORDER_INVALID` | An order failed validation | Usually a menu data problem | 3.5 |
| `PAY_TIMEOUT` | The payment terminal didn't answer within 30 s | Check the terminal | 4.1 |
| `CARD_READER_IO` | The card reader reported an I/O error | Clean the reader | 4.2 |
| `PRN_OFFLINE` | The receipt printer is offline | Check paper, cover and cable | 5.2 |
| `SCAN_DISC` | The barcode scanner disconnected | Check the scanner cable | 6.1 |

### 3.2 App stopped (APP_FATAL)

**Symptoms:** red screen or a blank desktop; the light bar is red or off; the log ends with an
`APP_FATAL` line.

1. The `KioskApp` service restarts the app on its own within 30 seconds. Wait one minute.
2. If the kiosk shows the welcome screen again, no action is needed. Note the time.
3. If the app stops again within an hour, **don't keep restarting it.** Read the last log lines
   before each stop (service menu, section 2.3). Two stops with the same exception after a software
   update point to the update, not the kiosk.
4. **Technician:** if the stops started with a new app version, roll the kiosk back to the previous
   version from the back office and report the version and the exception to the app team.

Known issue: app 2.4.0 stops with `APP_FATAL` "Unhandled exception in checkout worker" when a
combo meal has more than 9 items. Fixed in 2.4.1 (Appendix A).

### 3.3 App frozen

**Symptoms:** the screen doesn't react to touch, or shows the same screen for minutes; the light bar
stays pulsing blue with no customer at the kiosk.

1. Check that no customer is paying (the TP-7 shows its idle screen).
2. Use **Restart app** in the service menu. If the service menu doesn't open, switch the kiosk off
   at the rear switch, wait 10 seconds and switch it on.
3. If the kiosk freezes again the same day, report it with the times of both freezes. Repeated
   freezes on app 2.3.x are usually the memory problem in section 3.8.

### 3.4 Local order database (DB_CONN)

**Symptoms:** `DB_CONN` "could not connect to local order database"; orders can't be completed.

1. **Technician:** check that the Windows service `KioskOrderDB` is running. Start it if it's
   stopped.
2. Check free disk space on `C:`. The database stops when less than 2 GB is free. Clear old logs
   and receipts as in section 8.2.
3. If the service won't start after a power cut, the database may be damaged. Restore last night's
   copy from `C:\Kiosk\backup\` with the service menu's **Restore order database**. Orders taken
   since the copy stay on the store server.
4. Don't delete the database folder: unsent orders are lost.

### 3.5 Menu, prices and tax (MISSING_PRICE, ORDER_INVALID, TAX_SVC_503)

These come from data or services outside the kiosk. **Restarting the kiosk doesn't fix them.**

- `MISSING_PRICE` and `ORDER_INVALID`: the last menu publish was incomplete or had a mistake. Ask
  the back office to re-publish the store's menu. Kiosks pick up a new menu within 5 minutes.
- `TAX_SVC_503`: the central tax service is down or slow. If several stores report it at once, it's
  a central outage: report it once to the service desk, not per kiosk. Kiosks retry by themselves.

### 3.6 Inventory sync (INV_SYNC)

The kiosk syncs inventory with the store server every 5 minutes. A single `INV_SYNC` failure is
normal and needs no action. If it fails for more than 30 minutes, check the store network
(section 7). A proxy change at the store is the most common cause.

### 3.7 Staff session expired (AUTH_EXPIRED)

**Symptoms:** a staff override (refund, void) fails with `AUTH_EXPIRED` even though the staff member
just signed in.

The session token is only valid when the kiosk clock is within 5 minutes of the store server.

1. In the service menu, compare the kiosk time with the store server time.
2. **Technician:** if the clock is wrong, check that the Windows Time service is running and that the
   kiosk can reach the store's time server. A dead CMOS battery makes the clock reset to 2019 after
   every power cut: replace the battery (CR2032 on the SK-20 board).

### 3.8 High memory (MEM_WARN)

App versions 2.3.0 to 2.3.4 slowly use more memory and slow down after about 3 days without a
restart. `MEM_WARN` lines appear first; the app may freeze later (section 3.3).

1. Restart the app during a quiet period.
2. Update to app 2.4.1 or later, which fixes the leak (Appendix A).

Disk use above 90% has a different cause: see section 8.

## 4. Payment terminal (TP-7)

The TP-7 has its own guide: **TP-7 Payment Terminal Quick Guide**. This section covers what to check
from the kiosk.

### 4.1 Payment timeout (PAY_TIMEOUT)

**Symptoms:** "Payment terminal did not answer within 30s"; customers can't pay.

1. Look at the TP-7 screen.
   - Blank: check its USB cable at the terminal and at the kiosk PC (cabinet, port 3).
   - "Not paired": the terminal lost its pairing with the kiosk. Re-pair it (TP-7 guide §3.2).
     This happens after TP-7 firmware 4.8.0 is installed.
   - Idle screen but still timing out: restart the kiosk app (section 3.3, step 2).
2. If every kiosk in the store times out at once, the payment network is down: report it to the
   payment provider, not as a kiosk fault.

### 4.2 Card reader error (CARD_READER_IO)

**Symptoms:** "Card reader returned I/O error"; chip cards fail, contactless may still work.

1. Clean the chip reader with a cleaning card (TP-7 guide §5.1). Error `0x1F` is almost always dirty
   chip contacts.
2. If the error comes back within a week after cleaning, **Technician:** replace the TP-7 (TP-7
   guide §7). The reader head can't be replaced in the store.

### 4.3 Never restart the terminal during a payment

Restarting the kiosk app or the TP-7 while a payment is in progress can charge the customer without
completing the order. StackLens's maintenance lock and the TP-7's "Closed" screen (TP-7 guide §6)
prevent this; don't work around them.

## 5. Receipt printer (RP-80)

### 5.1 Printer lights

| Light | Meaning |
|---|---|
| Green steady | Ready |
| Green flashing | Printing |
| Red steady | Paper out or cover open |
| Red flashing | Paper jam or cutter fault |
| Off | No power |

### 5.2 Printer offline (PRN_OFFLINE)

1. Check the printer light (section 5.1). Load paper or close the cover if the light is red.
2. Check the USB cable and the power cable behind the printer.
3. If the printer goes offline every night and comes back after a restart, Windows is putting the USB
   port to sleep. **Technician:** turn off USB selective suspend in the kiosk's power plan.
4. If the light is red with paper loaded and the cover closed, the paper sensor may be dirty
   (section 5.4).

### 5.3 Loading paper

Use 80 mm thermal paper, 80 mm roll diameter at most. Open the cover with the green lever, drop the
roll in with the paper coming off the bottom, pull 5 cm out and close the cover firmly until it
clicks. The printer cuts the paper by itself.

### 5.4 Cleaning the paper sensor

A dirty paper-out sensor makes the printer report "paper out" with paper loaded.

1. Switch the kiosk off.
2. Open the printer cover and remove the roll.
3. Wipe the sensor (the small black window in the paper path) with a dry cotton bud. Don't use
   alcohol on the sensor window.
4. Reload the paper and switch the kiosk on.

### 5.5 Spooler stopped or jobs stuck

**Symptoms:** receipts don't print, the printer is green, and the Windows queue `Receipt Printer`
shows jobs waiting or the Print Spooler service is stopped.

1. Restart the Print Spooler service. Jobs in the queue are kept.
2. If jobs are still stuck, check the job list: jobs older than 15 minutes are for customers who have
   left. Clear them.
3. RP-80 driver 3.1.4 stops the spooler when a job is cancelled mid-print. **Technician:** update to
   driver 3.2.0 or later (Appendix A).

## 6. Barcode scanner (BS-2)

### 6.1 Scanner disconnected (SCAN_DISC)

1. Check that the scanner cable is in the **rear** USB port. The front ports lose power when the
   kiosk saves energy.
2. Unplug the scanner, wait 5 seconds and plug it in again. It beeps twice when ready.
3. If it still doesn't scan, reset it with the configuration card that comes with the scanner.

## 7. Network and kiosk offline

1. If **every kiosk in the store** is offline, the problem is the store network: ask staff to check
   the router and the internet line. Don't send a technician to the kiosks.
2. If **one kiosk** is offline, check its network cable (rear of the cabinet) and the link light on
   the port: green means a link, off means no cable or a dead switch port.
3. A proxy change at the store stops inventory sync (section 3.6) and StackLens heartbeats while
   orders still work. Check the proxy settings with the store's IT contact.

## 8. Disk and logs

### 8.1 Where files are

| Folder | Contents | Kept for |
|---|---|---|
| `C:\Kiosk\logs\` | App log `app.log`, rotated daily to `app.log.1` … `app.log.7` | 7 days |
| `C:\Kiosk\receipts\` | Receipt images for reprints | 30 days |
| `C:\Kiosk\backup\` | Nightly copy of the order database | 3 copies |

### 8.2 Disk nearly full

If disk use is above 90%:

1. Check `C:\Kiosk\receipts\`. App versions before 2.4.0 don't delete old receipts; delete receipt
   images older than 30 days.
2. Check `C:\Kiosk\logs\` for log files that aren't rotated (for example `app.log` over 500 MB):
   that means log rotation stopped. Report it with the app version.
3. Never delete `C:\Kiosk\backup\` or the database folder.

## 9. Restarting safely

1. Make sure no payment is in progress (section 4.3).
2. Restart the **app** first (service menu). Restart the **kiosk PC** only if the app restart
   doesn't help.
3. Never switch off during a software update (flashing amber light). An interrupted update needs a
   technician to reinstall the app.
4. After any restart, check that the kiosk reaches the welcome screen and prints a test receipt from
   the service menu.

## 10. Escalation

| Level | Who | Typical faults |
|---|---|---|
| L1 | Store staff | Paper, printer cover, cables, scanner, network checks |
| L2 | Field technician | Service menu work, drivers, clock, database restore, terminal replacement |
| L3 | App team or vendor | Repeated crashes on one version, menu data, central services |

When you escalate, include: store and kiosk number, the error code, the time it started, the app
version, what you already tried, and whether other kiosks in the store have the same fault.

## Appendix A. Versions and known issues

| Software or firmware | Version | Known issue | Fixed in |
|---|---|---|---|
| Kiosk app | 2.3.0–2.3.4 | Memory grows until the app slows or freezes (section 3.8) | 2.4.1 |
| Kiosk app | 2.4.0 | `APP_FATAL` on combo meals with more than 9 items (section 3.2) | 2.4.1 |
| Kiosk app | before 2.4.0 | Old receipt images never deleted (section 8.2) | 2.4.0 |
| RP-80 driver | 3.1.4 | Spooler stops when a job is cancelled mid-print (section 5.5) | 3.2.0 |
| TP-7 firmware | 4.8.0 | Pairing with the kiosk is reset after the update (section 4.1) | 4.8.2 |
