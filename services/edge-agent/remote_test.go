package main

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestLoopbackTarget(t *testing.T) {
	for _, ok := range []string{"127.0.0.1:5900", "localhost:5900", "[::1]:5900", "127.0.0.2:3389"} {
		if err := loopbackTarget(ok); err != nil {
			t.Errorf("%s refused: %v", ok, err)
		}
	}
	for _, bad := range []string{"10.0.0.5:5900", "0.0.0.0:5900", "kiosk.local:5900", "127.0.0.1", "", "example.com:443"} {
		if loopbackTarget(bad) == nil {
			t.Errorf("%s allowed", bad)
		}
	}
}

// A kiosk with no payment source opens a session without the maintenance lock, and the bytes reach
// the screen server through the tunnel.
func TestRemoteSessionWithoutPaymentSource(t *testing.T) {
	// The "VNC server": sends a greeting, reads what the viewer sends, then closes.
	screen, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer screen.Close()
	fromViewer := make(chan string, 1)
	go func() {
		c, err := screen.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		_, _ = io.WriteString(c, "RFB 003.008\n")
		b := make([]byte, 5)
		_, _ = io.ReadFull(c, b)
		fromViewer <- string(b)
	}()

	// The "StackLens server": begin says go; the tunnel upgrades, reads the greeting, answers.
	var beginBody map[string]any
	fromScreen := make(chan string, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/agent/commands/9/begin":
			_ = json.NewDecoder(r.Body).Decode(&beginBody)
			_, _ = io.WriteString(w, `{"go":true}`)
		case r.URL.Path == "/api/agent/remote/3":
			conn, rw, _ := w.(http.Hijacker).Hijack()
			defer conn.Close()
			_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: stacklens-tunnel\r\nConnection: Upgrade\r\n\r\n")
			_ = rw.Flush()
			line, _ := rw.ReadString('\n')
			fromScreen <- line
			_, _ = io.WriteString(conn, "hello")
			time.Sleep(200 * time.Millisecond)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	buf, err := openBuffer(t.TempDir(), 100)
	if err != nil {
		t.Fatal(err)
	}
	a := newAgent(t.TempDir(), &Identity{Server: srv.URL, KeyID: "k", DeviceKey: "d", DeviceUID: "u"}, buf)
	if err := buf.JournalStart(9, "n", "open_remote_session"); err != nil {
		t.Fatal(err)
	}
	cmd := &Command{CommandID: 9, Action: "open_remote_session",
		Params: map[string]any{"session_id": float64(3), "minutes": float64(1)}, Validation: map[string]any{"timeout_sec": float64(1)}}
	local := LocalConfig{RemoteDesktop: &RemoteDesktopConfig{Target: screen.Addr().String()}}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	a.remoteSession(ctx, cmd, local, effectiveConfig{})

	if got := <-fromScreen; got != "RFB 003.008\n" {
		t.Fatalf("viewer got %q from the screen", got)
	}
	if got := <-fromViewer; got != "hello" {
		t.Fatalf("screen got %q from the viewer", got)
	}
	if _, ok := beginBody["lock"]; ok {
		t.Fatalf("begin sent a lock without a payment source: %v", beginBody)
	}
	items, err := buf.Live(time.Time{}, 10)
	if err != nil || len(items) != 1 {
		t.Fatalf("want one result item, got %d (%v)", len(items), err)
	}
	var body struct {
		Payload commandResult `json:"payload"`
	}
	_ = json.Unmarshal(items[0].Body, &body)
	if body.Payload.Status != "ended" || body.Payload.Lock != nil || !body.Payload.ActionRan {
		t.Fatalf("result = %+v", body.Payload)
	}
	if out, _ := buf.OutstandingLocks(0); len(out) != 0 {
		t.Fatalf("journal has a lock: %v", out)
	}
}
