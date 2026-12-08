package main

import (
	"context"
	"testing"
)

// With no payment source, telemetry says so; a journalled lock is still reported as unknown.
func TestPaymentTelemetryWithoutSource(t *testing.T) {
	buf, err := openBuffer(t.TempDir(), 100)
	if err != nil {
		t.Fatal(err)
	}
	a := &Agent{buf: buf}

	tel := Telemetry{Extra: map[string]any{}}
	a.addPaymentTelemetry(context.Background(), &tel)
	if tel.Extra["payment_source"] != "none" || tel.Extra["payment_lock"] != nil || tel.PaymentState != nil {
		t.Fatalf("no journalled lock: got extra %v, payment_state %v", tel.Extra, tel.PaymentState)
	}

	if err := buf.JournalStart(7, "nonce", "restart_app"); err != nil {
		t.Fatal(err)
	}
	if err := buf.JournalLock(7, jLockUnknown, lockUnknown, ""); err != nil {
		t.Fatal(err)
	}
	tel = Telemetry{Extra: map[string]any{}}
	a.addPaymentTelemetry(context.Background(), &tel)
	if tel.Extra["payment_source"] != "none" || tel.Extra["payment_lock"] != "unknown" {
		t.Fatalf("journalled lock: got extra %v", tel.Extra)
	}
}
