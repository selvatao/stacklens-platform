# TP-7 Payment Terminal — Quick Guide

Document TP7-QG, revision 4, May 2026. Fictional sample for StackLens testing.

## 1. Overview

The TP-7 is a countertop and kiosk payment terminal for chip, contactless and mobile payments. In an
SK-20 kiosk it's connected by USB and paired with the kiosk app. The terminal, not the kiosk app,
knows whether a payment is in progress.

## 2. Screen messages

| Message | Meaning | What to do |
|---|---|---|
| Welcome / idle logo | Ready | — |
| Processing | A payment is in progress | Don't restart anything |
| Not paired | The terminal isn't paired with the kiosk app | Re-pair (§3.2) |
| Closed | The terminal refuses new payments (maintenance lock) | Wait for the kiosk to return to service (§6) |
| Reader error 0x1F | Chip contacts can't be read | Clean the reader (§5.1) |
| Reader error 0x22 | Reader hardware fault | Replace the terminal (§7) |
| Updating | Firmware update in progress | Don't unplug; takes up to 10 minutes |
| No host | The terminal can't reach the payment network | Check the store network; report to the payment provider if all terminals show it |

## 3. Connecting to the kiosk

### 3.1 Cables

The TP-7 takes power and data over one USB cable to the kiosk PC (port 3 inside the SK-20 cabinet).
A loose cable shows as a blank terminal screen and `PAY_TIMEOUT` in the kiosk log.

### 3.2 Re-pairing with the kiosk

Needed when the terminal shows "Not paired", after firmware 4.8.0 is installed, or after a terminal
is replaced.

1. Make sure no payment is in progress.
2. On the kiosk, open the service menu (kiosk manual §2.3) and choose **Payment → Pair terminal**.
   The kiosk shows a 6-digit code.
3. On the TP-7, press the menu key, choose **Admin → Pair** and enter the code.
4. The terminal shows "Paired" and returns to its idle screen. Make a test payment of the minimum
   amount and refund it.

Restarting the kiosk app or the PC does **not** fix a lost pairing.

## 4. Firmware

### 4.1 Versions

| Version | Notes |
|---|---|
| 4.7.x | Stable |
| 4.8.0 | Resets the pairing with the kiosk after installation: every kiosk must be re-paired (§3.2) |
| 4.8.2 | Keeps the pairing during updates. Recommended |

### 4.2 Updates

Firmware updates are pushed by the payment provider overnight. A terminal that was updated shows its
version on the **Admin → About** screen.

## 5. Card reader

### 5.1 Cleaning

Clean the chip reader once a month, and whenever chip cards fail with reader error 0x1F:

1. Insert a TP-7 cleaning card into the chip slot and pull it out slowly. Repeat 3 times.
2. Wipe the contactless area with a soft dry cloth.

### 5.2 Contactless only

If chip cards fail but contactless works, the chip reader is dirty or worn: clean it first (§5.1).

## 6. Maintenance lock ("Closed")

When StackLens holds the maintenance lock for a kiosk, the TP-7 shows "Closed" and refuses new
payments. A payment already in progress finishes first. The lock is released when the kiosk passes
its health check again. Don't unplug the terminal to clear "Closed".

## 7. Replacing a terminal

**Technician only.**

1. Make sure the kiosk shows "out of service" (steady amber light).
2. Unplug the USB cable and remove the two mounting screws.
3. Fit the new terminal and plug it in.
4. Pair it with the kiosk (§3.2) and make a test payment.
5. Return the old terminal to the payment provider in its secure bag. Don't open it.
