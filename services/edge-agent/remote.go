package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Remote desktop (plan §6 phase 4d, D10). `open_remote_session` is the only way a technician can
// reach the kiosk's screen, and only if agent.json opts in:
//
//	"remote_desktop": {"target": "127.0.0.1:5900", "protocol": "vnc"}
//
// The target must be on loopback: a VNC server (or RDP shadowing gateway) that listens on this
// machine only. The agent takes the maintenance lock, confirms payments are idle and calls begin,
// as for a recovery; then it connects to the target and opens an outbound tunnel to StackLens, and
// copies bytes both ways until either side closes or the time limit passes. Nothing listens on the
// store network. Afterwards it checks the kiosk's health and releases the lock only if that passes.

// RemoteDesktopConfig is agent.json "remote_desktop".
type RemoteDesktopConfig struct {
	Target   string `json:"target"`
	Protocol string `json:"protocol,omitempty"` // vnc (default) or rdp
}

func loopbackTarget(t string) error {
	host, port, err := net.SplitHostPort(t)
	if err != nil || port == "" {
		return fmt.Errorf("remote_target_invalid: %q", t)
	}
	if host == "localhost" {
		return nil
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		return nil
	}
	return fmt.Errorf("remote_target_not_loopback: %q", t)
}

func paramInt(p map[string]any, k string) int64 {
	if f, ok := p[k].(float64); ok {
		return int64(f)
	}
	return 0
}

func (a *Agent) remoteSession(ctx context.Context, cmd *Command, local LocalConfig, cfg effectiveConfig) {
	res := commandResult{CommandID: cmd.CommandID, Action: cmd.Action}
	done := func(status, reason, step string) {
		res.Status, res.Reason, res.FailedStep = status, reason, step
		a.finish(cmd.CommandID, res, true)
	}

	// Local allow-list: opted in, loopback target, the protocol it's configured for.
	rd := local.RemoteDesktop
	if rd == nil || rd.Target == "" {
		done("rejected", "remote_desktop_not_enabled_on_kiosk", "allow_list")
		return
	}
	if err := loopbackTarget(rd.Target); err != nil {
		done("rejected", err.Error(), "allow_list")
		return
	}
	proto := rd.Protocol
	if proto == "" {
		proto = "vnc"
	}
	if want, _ := cmd.Params["protocol"].(string); want != "" && want != proto {
		done("rejected", "protocol_not_allowed: "+want, "allow_list")
		return
	}
	sessionID := paramInt(cmd.Params, "session_id")
	minutes := paramInt(cmd.Params, "minutes")
	if sessionID <= 0 || minutes <= 0 || minutes > 120 {
		done("rejected", "bad_session_params", "allow_list")
		return
	}

	if out, _ := a.buf.OutstandingLocks(cmd.CommandID); len(out) > 0 {
		done("skipped", "kiosk_out_of_service", "precheck")
		return
	}
	// Lock, payment check, begin: the same order as a recovery (plan §3). A kiosk with no payment
	// source has no payments to protect and no lock to take: the session goes straight to begin.
	tag := ownerTag(a.id)
	release := func() bool { return true }
	body := map[string]any{}
	if a.payment != nil {
		lr, reason := a.takeLock(ctx, cmd.CommandID, tag)
		res.Lock = lr
		if reason != "" {
			done("skipped", reason, "lock")
			return
		}
		release = func() bool { return a.release(ctx, cmd.CommandID, tag, res.Lock) }
		pc, reason := a.paymentCheck(ctx)
		res.PaymentCheck = pc
		if reason != "" {
			release()
			done("skipped", reason, "payment_check")
			return
		}
		body = map[string]any{"payment_check": res.PaymentCheck,
			"lock": map[string]any{"request_id": res.Lock.RequestID, "state": "held", "acquired_at": res.Lock.AcquiredAt}}
	} else {
		log.Printf("command %d: no payment source on this kiosk; remote session without the maintenance lock", cmd.CommandID)
	}
	started := time.Now()
	bctx, cancel := context.WithTimeout(ctx, goWindow-time.Second)
	br, err := a.client.Begin(bctx, cmd.CommandID, body)
	cancel()
	noGo := ""
	switch {
	case err != nil:
		noGo = "begin_no_go:no_answer"
	case !br.Go:
		noGo = "begin_no_go:" + br.Reason
	case time.Since(started) >= goWindow:
		noGo = "go_window_expired"
	}
	if noGo != "" {
		release()
		done("skipped", noGo, "begin")
		return
	}
	_ = a.buf.JournalState(cmd.CommandID, jExecuting)

	// The screen server on this machine, then the outbound tunnel.
	target, err := net.DialTimeout("tcp", rd.Target, 5*time.Second)
	if err != nil {
		release()
		done("failed", "target_unreachable: "+rd.Target, "connect")
		return
	}
	tctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	tun, err := a.client.OpenTunnel(tctx, sessionID)
	cancel()
	if err != nil {
		target.Close()
		release()
		done("failed", "tunnel_refused: "+err.Error(), "tunnel")
		return
	}
	log.Printf("command %d: remote session %d open (%s %s, up to %d min)", cmd.CommandID, sessionID, proto, rd.Target, minutes)
	res.ActionRan = true

	// Copy until either side closes; the agent enforces the time limit too (plus a minute's grace).
	limit := time.Duration(minutes)*time.Minute + time.Minute
	var toServer, toTarget atomic.Int64
	var once sync.Once
	endReason := "tunnel_closed"
	var mu sync.Mutex
	closeBoth := func(why string) {
		once.Do(func() {
			mu.Lock()
			endReason = why
			mu.Unlock()
			tun.Close()
			target.Close()
		})
	}
	timer := time.AfterFunc(limit, func() { closeBoth("time_limit_on_kiosk") })
	stop := context.AfterFunc(ctx, func() { closeBoth("agent_stopping") })
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		n, _ := io.Copy(tun, target)
		toServer.Add(n)
		closeBoth("screen_server_closed")
	}()
	go func() {
		defer wg.Done()
		n, _ := io.Copy(target, tun)
		toTarget.Add(n)
		closeBoth("tunnel_closed")
	}()
	wg.Wait()
	timer.Stop()
	stop()
	_ = a.buf.JournalState(cmd.CommandID, jExecuted)
	mu.Lock()
	why := endReason
	mu.Unlock()
	res.ActionOutput = fmt.Sprintf("session %d: %s after %s; %d bytes to the viewer, %d from it",
		sessionID, why, time.Since(started).Round(time.Second), toServer.Load(), toTarget.Load())
	log.Printf("command %d: %s", cmd.CommandID, res.ActionOutput)

	// Health check, then release the lock only if it passes (plan §3).
	v := a.validate(ctx, cmd, cfg, validationTimeout(cmd))
	res.Validation = &v
	if !v.OK {
		done("failed", "validation_failed", "validation") // stays locked: Return to service
		return
	}
	if !release() {
		done("failed", "lock_release_unconfirmed", "release")
		return
	}
	done("ended", why, "")
}

// tunnelConn reads through the buffered reader that parsed the upgrade response.
type tunnelConn struct {
	net.Conn
	r *bufio.Reader
}

func (t *tunnelConn) Read(p []byte) (int, error) { return t.r.Read(p) }

// OpenTunnel opens the outbound tunnel for a session: an HTTP upgrade to "stacklens-tunnel",
// authenticated with the device key. After 101 the connection carries the screen protocol.
func (c *Client) OpenTunnel(ctx context.Context, sessionID int64) (net.Conn, error) {
	u, err := url.Parse(c.server)
	if err != nil {
		return nil, err
	}
	host := u.Host
	if u.Port() == "" {
		if u.Scheme == "https" {
			host = net.JoinHostPort(u.Hostname(), "443")
		} else {
			host = net.JoinHostPort(u.Hostname(), "80")
		}
	}
	d := &net.Dialer{Timeout: 10 * time.Second}
	var conn net.Conn
	if u.Scheme == "https" {
		conn, err = (&tls.Dialer{NetDialer: d, Config: &tls.Config{ServerName: u.Hostname(), MinVersion: tls.VersionTLS12}}).DialContext(ctx, "tcp", host)
	} else {
		conn, err = d.DialContext(ctx, "tcp", host)
	}
	if err != nil {
		return nil, err
	}
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}
	idMu.RLock()
	auth := "Device " + c.id.KeyID + "." + c.id.DeviceKey
	idMu.RUnlock()
	path := strings.TrimRight(u.Path, "/") + fmt.Sprintf("/api/agent/remote/%d", sessionID)
	req := "GET " + path + " HTTP/1.1\r\nHost: " + u.Host + "\r\nUser-Agent: stacklens-agent/" + version +
		"\r\nAuthorization: " + auth + "\r\nConnection: Upgrade\r\nUpgrade: stacklens-tunnel\r\n\r\n"
	if _, err := io.WriteString(conn, req); err != nil {
		conn.Close()
		return nil, err
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, nil)
	if err != nil {
		conn.Close()
		return nil, err
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		conn.Close()
		return nil, errors.New("server returned " + resp.Status)
	}
	_ = conn.SetDeadline(time.Time{})
	return &tunnelConn{Conn: conn, r: br}, nil
}
