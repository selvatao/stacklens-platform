package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"sync"
	"time"

	"github.com/google/uuid"
)

const (
	// Items newer than this go on the live lane; older ones (left over from an outage) are replayed.
	liveWindow      = 20 * time.Second
	liveBatchLimit  = 200
	replayBatch     = 200
	replayPerRound  = 10 // replay batches per send round, so live data is never starved
	configRefresh   = 5 * time.Minute
	defaultInterval = 15 * time.Second
)

type effectiveConfig struct {
	Interval         time.Duration
	AppHealthURL     string
	AppLogPath       string
	WatchedProcesses []string
	Printers         []string
	Payment          PaymentConfig
}

// Agent runs the collect → buffer → send loop.
type Agent struct {
	dataDir string
	id      *Identity
	client  *Client
	buf     *Buffer

	bootID string
	seqMu  sync.Mutex
	seq    int64

	cfgMu sync.RWMutex
	cfg   effectiveConfig

	sendNow chan struct{}

	payment    PaymentAdapter // nil when no payment source is configured
	paymentCfg PaymentConfig
	// jobFirstSeen tracks when each print job was first seen, to tell a stuck queue (S4c).
	jobFirstSeen map[string]time.Time

	rec recoveryState

	// procs tracks per-process CPU time between samples for top-process attribution (S5).
	procs procTracker

	// lastFailure is when a send last failed. Items that already existed then belong to the backlog
	// and go on the replay lane, so after a reconnect only the current tick is sent live (plan §3).
	lastFailure time.Time
}

func newAgent(dataDir string, id *Identity, buf *Buffer) *Agent {
	return &Agent{
		dataDir: dataDir,
		id:      id,
		client:  newClient(id.Server, id),
		buf:     buf,
		// A new boot_id each time the agent starts; seq starts again at 1 (plan §3).
		bootID:  uuid.NewString(),
		cfg:     effectiveConfig{Interval: defaultInterval},
		sendNow: make(chan struct{}, 1),

		jobFirstSeen: map[string]time.Time{},
		rec:          recoveryState{pending: map[int64]bool{}, rejected: map[string]time.Time{}},
	}
}

func (a *Agent) nextSeq() int64 {
	a.seqMu.Lock()
	defer a.seqMu.Unlock()
	a.seq++
	return a.seq
}

func (a *Agent) config() effectiveConfig {
	a.cfgMu.RLock()
	defer a.cfgMu.RUnlock()
	return a.cfg
}

// refreshConfig merges the server's monitoring profile with local overrides in agent.json.
func (a *Agent) refreshConfig(ctx context.Context) {
	local := loadLocalConfig(a.dataDir)
	next := a.config()
	if sc, err := a.client.Config(ctx); err == nil {
		if sc.IntervalSec >= 5 {
			next.Interval = time.Duration(sc.IntervalSec) * time.Second
		}
		next.AppHealthURL, next.AppLogPath = sc.AppHealthURL, sc.AppLogPath
		next.WatchedProcesses, next.Printers = sc.WatchedProcesses, sc.Printers
		a.adoptHandovers(sc.CommandKeyHandovers)
		a.maybeRotateDeviceKey(ctx, sc.RotateDeviceKey, sc.DeviceKeyMaxAgeDays)
	} else {
		log.Printf("config: using last known settings (%v)", err)
	}
	if local.AppHealthURL != "" {
		next.AppHealthURL = local.AppHealthURL
	}
	if local.AppLogPath != "" {
		next.AppLogPath = local.AppLogPath
	}
	if len(local.WatchedProcesses) > 0 {
		next.WatchedProcesses = local.WatchedProcesses
	}
	if len(local.Printers) > 0 {
		next.Printers = local.Printers
	}
	next.Payment = PaymentConfig{}
	if local.Payment != nil {
		next.Payment = *local.Payment
	}
	if next.Payment != a.paymentCfg {
		p, err := newPaymentAdapter(next.Payment)
		if err != nil {
			log.Printf("config: %v", err)
		}
		a.payment, a.paymentCfg = p, next.Payment
	}
	a.cfgMu.Lock()
	a.cfg = next
	a.cfgMu.Unlock()
}

// newItem stamps an item with event_id (UUIDv7), boot_id, seq and observed_at and buffers it.
func (a *Agent) newItem(kind string, fields map[string]any) error {
	it, err := a.makeItem(kind, fields)
	if err != nil {
		return err
	}
	return a.buf.Add(it)
}

// makeItem builds a stamped item without buffering it.
func (a *Agent) makeItem(kind string, fields map[string]any) (Item, error) {
	id, err := uuid.NewV7()
	if err != nil {
		return Item{}, err
	}
	now := time.Now().UTC()
	seq := a.nextSeq()
	body := map[string]any{
		"event_id":    id.String(),
		"boot_id":     a.bootID,
		"seq":         seq,
		"observed_at": now.Format(time.RFC3339Nano),
	}
	for k, v := range fields {
		body[k] = v
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return Item{}, err
	}
	return Item{EventID: id.String(), Kind: kind, Seq: seq, ObservedAt: now, Body: raw}, nil
}

func (a *Agent) triggerSend() {
	select {
	case a.sendNow <- struct{}{}:
	default:
	}
}

// Run blocks until ctx is cancelled.
func (a *Agent) Run(ctx context.Context) {
	log.Printf("agent %s starting: kiosk %s, store %s, server %s, boot %s",
		version, a.id.KioskNumber, a.id.StoreNumber, a.id.Server, a.bootID)
	applyResourceCaps()
	go a.watchdog(ctx)
	a.refreshConfig(ctx)
	// Before anything else: report interrupted commands and any lock still held (plan §3).
	a.reconcile(ctx)
	a.ensureCommandKey(ctx)
	_ = a.buf.PruneJournal()

	appErrors := make(chan AppErrorLine, 100)
	go tailAppLog(ctx, func() string { return a.config().AppLogPath }, appErrors)
	go a.sender(ctx)
	go a.commandLoop(ctx)

	a.tick(ctx)
	timer := time.NewTimer(a.config().Interval)
	// STACKLENS_AGENT_CONFIG_SEC shortens the config check for tests; real kiosks use 5 minutes.
	cfgTicker := time.NewTicker(time.Duration(envInt("STACKLENS_AGENT_CONFIG_SEC", int(configRefresh.Seconds()))) * time.Second)
	defer cfgTicker.Stop()

	for {
		select {
		case <-ctx.Done():
			log.Printf("agent stopping")
			return
		case <-cfgTicker.C:
			a.refreshConfig(ctx)
		case e := <-appErrors:
			if err := a.newItem("event", map[string]any{
				"type": "app_error", "severity": "error",
				"payload": map[string]any{"line": e.Line, "file": e.File},
			}); err != nil {
				log.Printf("buffer: %v", err)
			}
			a.triggerSend()
		case <-timer.C:
			a.tick(ctx)
			timer.Reset(a.config().Interval)
		}
	}
}

// tick records one heartbeat and one telemetry sample, then sends.
func (a *Agent) tick(ctx context.Context) {
	if err := a.newItem("heartbeat", nil); err != nil {
		log.Printf("buffer: %v", err)
	}
	cfg := a.config()
	t := collect(ctx, a.id.Server, cfg)
	if t.Extra == nil {
		t.Extra = map[string]any{}
	}
	a.addPaymentTelemetry(ctx, &t)
	if len(cfg.Printers) > 0 {
		if jobs, ok := printJobs(ctx, cfg.Printers[0]); ok {
			t.Extra["print_jobs"] = a.trackJobs(jobs)
		}
	}
	if top := a.procs.sample(ctx, t.CPU, t.Mem); top != nil {
		t.Extra["top_processes"] = top
	}
	// What Return to service checks on the server: a passing validation < 60 s old.
	t.Extra["validation"] = quickValidation(t, a.payment != nil)
	if len(t.Extra) == 0 {
		t.Extra = nil
	}
	fields := map[string]any{}
	raw, _ := json.Marshal(t)
	_ = json.Unmarshal(raw, &fields)
	if err := a.newItem("telemetry", fields); err != nil {
		log.Printf("buffer: %v", err)
	}
	a.triggerSend()
}

// addPaymentTelemetry reports the payment state and the maintenance lock as the agent sees them.
func (a *Agent) addPaymentTelemetry(ctx context.Context, t *Telemetry) {
	// A lock the agent journalled but couldn't confirm or release keeps the kiosk out of service
	// until Return to service, even if the payment source no longer shows it (plan §5 rule 17).
	journalled := false
	if out, _ := a.buf.OutstandingLocks(0); len(out) > 0 {
		journalled = true
	}
	if a.payment == nil {
		// No payment source in agent.json: say so, so the server can clear a lock state it can no
		// longer confirm. A journalled lock is still reported: it may be held where it was taken.
		t.Extra["payment_source"] = "none"
		if journalled {
			t.Extra["payment_lock"] = "unknown"
		}
		return
	}
	state, lock := paymentTelemetry(ctx, a.payment, ownerTag(a.id))
	if lock != "stacklens" && journalled {
		lock = "unknown"
	}
	t.PaymentState = ptr(state)
	t.Extra["payment_lock"] = lock
}

// trackJobs reports how many jobs are queued and how long the oldest has been waiting. Age is
// counted from when the agent first saw the job, so it never overstates (it restarts at zero after
// an agent restart).
func (a *Agent) trackJobs(ids []string) map[string]any {
	now := time.Now()
	seen := make(map[string]time.Time, len(ids))
	oldest := 0.0
	// The job list is shown to the operator who approves clearing the queue (plan §5 rule 16).
	list := []map[string]any{}
	for _, id := range ids {
		first, ok := a.jobFirstSeen[id]
		if !ok {
			first = now
		}
		seen[id] = first
		age := now.Sub(first).Seconds()
		if age > oldest {
			oldest = age
		}
		if len(list) < 20 {
			list = append(list, map[string]any{"id": id, "age_sec": int(age)})
		}
	}
	a.jobFirstSeen = seen
	return map[string]any{"count": len(ids), "oldest_age_sec": int(oldest), "jobs": list}
}

// sender is the only goroutine that sends, so items go out in sequence order.
func (a *Agent) sender(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-a.sendNow:
			a.sendRound(ctx)
		}
	}
}

// sendRound sends current items on the live lane first, then drains the backlog oldest-first on
// the replay lane (plan §3). Anything not acknowledged stays in the buffer for the next round.
func (a *Agent) sendRound(ctx context.Context) {
	cutoff := time.Now().Add(-liveWindow)
	if a.lastFailure.After(cutoff) {
		cutoff = a.lastFailure
	}

	live, err := a.buf.Live(cutoff, liveBatchLimit)
	if err != nil {
		log.Printf("buffer: %v", err)
		return
	}
	// The server checks that live seq numbers keep rising, so consecutive runs of one kind are
	// sent in order, and the round stops at the first failure.
	for start := 0; start < len(live); {
		end := start + 1
		for end < len(live) && live[end].Kind == live[start].Kind {
			end++
		}
		if !a.send(ctx, live[start].Kind, "live", live[start:end]) {
			return
		}
		start = end
	}

	for round := 0; round < replayPerRound; round++ {
		sentAny := false
		for _, kind := range []string{"event", "telemetry", "heartbeat"} {
			batch, err := a.buf.Backlog(kind, cutoff, replayBatch)
			if err != nil {
				log.Printf("buffer: %v", err)
				return
			}
			if len(batch) == 0 {
				continue
			}
			if !a.send(ctx, kind, "replay", batch) {
				return
			}
			sentAny = true
		}
		if !sentAny {
			return
		}
	}
	a.triggerSend() // more backlog left: continue next round
}

func (a *Agent) send(ctx context.Context, kind, lane string, items []Item) bool {
	resp, err := a.client.Send(ctx, kind, lane, items)
	if err != nil {
		var apiErr *apiError
		if errors.As(err, &apiErr) && apiErr.Status == 400 {
			// The server will never accept these; drop them instead of retrying forever.
			log.Printf("send %s/%s rejected, dropping %d item(s): %v", lane, kind, len(items), err)
			ids := make([]string, len(items))
			for i, it := range items {
				ids[i] = it.EventID
			}
			_ = a.buf.Ack(ids)
			return true
		}
		log.Printf("send %s/%s failed, keeping %d item(s): %v", lane, kind, len(items), err)
		a.lastFailure = time.Now()
		return false
	}
	if err := a.buf.Ack(resp.Acked); err != nil {
		log.Printf("buffer ack: %v", err)
		return false
	}
	if lane == "replay" || resp.Duplicates > 0 {
		log.Printf("sent %s/%s: %d accepted, %d duplicate, %d live, %d replayed",
			lane, kind, resp.Accepted, resp.Duplicates, resp.Live, resp.Replayed)
	}
	return true
}
