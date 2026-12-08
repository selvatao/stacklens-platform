// Command stacklens-agent is the StackLens edge agent for kiosks (kiosk self-healing POC).
//
//	stacklens-agent enroll --server https://stacklens.example --token slk_enr_...
//	stacklens-agent run                 # foreground
//	stacklens-agent install | uninstall | start | stop   # Windows service / systemd / launchd
//	stacklens-agent status
//
// It only makes outbound HTTPS requests to the StackLens server. It runs only the compiled-in
// recovery actions in signed commands, on what the local allow-list in agent.json names.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"github.com/google/uuid"
	"github.com/kardianos/service"
)

var version = "0.5.1"

func defaultDataDir() string {
	if runtime.GOOS == "windows" {
		if pd := os.Getenv("ProgramData"); pd != "" {
			return filepath.Join(pd, "StackLens", "agent")
		}
	}
	if runtime.GOOS == "darwin" {
		return "/Library/Application Support/StackLens/agent"
	}
	return "/var/lib/stacklens-agent"
}

func usage() {
	fmt.Fprintf(os.Stderr, `stacklens-agent %s

Usage:
  stacklens-agent enroll --server URL --token TOKEN [--data-dir DIR]
  stacklens-agent run [--data-dir DIR]
  stacklens-agent install|uninstall|start|stop [--data-dir DIR]
  stacklens-agent status [--data-dir DIR]
  stacklens-agent payment-check [--lock] [--data-dir DIR]
  stacklens-agent version
`, version)
}

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	cmd := os.Args[1]
	fs := flag.NewFlagSet(cmd, flag.ExitOnError)
	dataDir := fs.String("data-dir", defaultDataDir(), "where the agent keeps its identity and buffer")
	server := fs.String("server", "", "StackLens server URL (enroll only)")
	token := fs.String("token", "", "one-time enrolment token (enroll only)")
	maxItems := fs.Int("max-buffer", 50000, "most items kept while offline")
	withLock := fs.Bool("lock", false, "payment-check: also take, read back and release the maintenance lock")
	_ = fs.Parse(os.Args[2:])

	switch cmd {
	case "version":
		fmt.Println(version)
	case "enroll", "enrol":
		if err := enrol(*dataDir, *server, *token); err != nil {
			log.Fatalf("enrolment failed: %v", err)
		}
	case "run":
		if err := runService(*dataDir, *maxItems, ""); err != nil {
			log.Fatal(err)
		}
	case "install", "uninstall", "start", "stop":
		if err := runService(*dataDir, *maxItems, cmd); err != nil {
			log.Fatal(err)
		}
		fmt.Printf("%s: done\n", cmd)
	case "status":
		if err := status(*dataDir); err != nil {
			log.Fatal(err)
		}
	case "payment-check":
		if err := paymentCheck(*dataDir, *withLock); err != nil {
			log.Fatal(err)
		}
	default:
		usage()
		os.Exit(2)
	}
}

func enrol(dataDir, server, token string) error {
	if server == "" || token == "" {
		return errors.New("--server and --token are required")
	}
	uid := deviceUID()
	if uid == "" {
		return errors.New("couldn't determine a device id")
	}
	hw, hostname, osName := hardwareInfo()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	resp, err := newClient(server, nil).Enrol(ctx, token, uid, hostname, osName, hw)
	if err != nil {
		return err
	}
	id := &Identity{
		Server: server, KioskNumber: resp.KioskNumber, StoreNumber: resp.StoreNumber,
		KeyID: resp.KeyID, DeviceKey: resp.DeviceKey, DeviceUID: uid,
		CommandPublicKey: resp.CommandPublicKey,
		KeyIssuedAt:      time.Now().UTC().Format(time.RFC3339),
	}
	if err := saveIdentity(dataDir, id); err != nil {
		return fmt.Errorf("enrolled, but couldn't save the device key: %w", err)
	}
	fmt.Printf("Enrolled as kiosk %s in store %s. Identity saved in %s\n", id.KioskNumber, id.StoreNumber, dataDir)
	return nil
}

func status(dataDir string) error {
	id, err := loadIdentity(dataDir)
	if err != nil {
		return errNotEnrolled
	}
	buf, err := openBuffer(dataDir, 1<<30)
	if err != nil {
		return err
	}
	defer buf.Close()
	n, _ := buf.Count()
	fmt.Printf("kiosk %s, store %s, server %s, %d item(s) waiting to be sent\n", id.KioskNumber, id.StoreNumber, id.Server, n)
	return nil
}

// paymentCheck tests the payment adapter by hand: read the payment state and, with --lock, take
// the maintenance lock, read it back, read the payment state under the lock and release it. It's a
// test tool; the guarded recovery sequence that uses these steps is phase 3.
func paymentCheck(dataDir string, withLock bool) error {
	id, err := loadIdentity(dataDir)
	if err != nil {
		return errNotEnrolled
	}
	local := loadLocalConfig(dataDir)
	if local.Payment == nil {
		return errors.New(`no "payment" section in agent.json`)
	}
	p, err := newPaymentAdapter(*local.Payment)
	if err != nil || p == nil {
		return fmt.Errorf("payment adapter: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	failed := false
	step := func(name string, v any, err error) {
		if err != nil {
			failed = true
			fmt.Printf("FAIL %-22s %v\n", name, err)
			return
		}
		b, _ := json.Marshal(v)
		fmt.Printf("ok   %-22s %s\n", name, b)
	}

	s, err := p.GetPaymentState(ctx)
	step("payment state", s, err)
	if !withLock {
		if failed {
			return errors.New("payment check failed")
		}
		return nil
	}
	tag := ownerTag(id)
	l, err := p.AcquireLock(ctx, tag, uuid.NewString())
	step("acquire lock", l, err)
	l, err = p.ReadLock(ctx)
	if err == nil && (!l.Held || l.OwnerTag != tag) {
		err = fmt.Errorf("read-back doesn't show our lock: %+v", l)
	}
	step("read back lock", l, err)
	s, err = p.GetPaymentState(ctx)
	step("payment state (locked)", s, err)
	err = p.ReleaseLock(ctx, tag)
	step("release lock", map[string]string{"owner_tag": tag}, err)
	l, err = p.ReadLock(ctx)
	step("lock after release", l, err)
	if failed {
		return errors.New("payment check failed")
	}
	return nil
}

// program adapts the agent to kardianos/service (Windows service, systemd, launchd).
type program struct {
	dataDir  string
	maxItems int
	cancel   context.CancelFunc
	done     chan struct{}
}

func (p *program) Start(s service.Service) error {
	id, err := loadIdentity(p.dataDir)
	if err != nil {
		return errNotEnrolled
	}
	buf, err := openBuffer(p.dataDir, p.maxItems)
	if err != nil {
		return fmt.Errorf("open buffer: %w", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	p.cancel, p.done = cancel, make(chan struct{})
	go func() {
		defer close(p.done)
		defer buf.Close()
		newAgent(p.dataDir, id, buf).Run(ctx)
	}()
	return nil
}

func (p *program) Stop(s service.Service) error {
	if p.cancel != nil {
		p.cancel()
		select {
		case <-p.done:
		case <-time.After(10 * time.Second):
		}
	}
	return nil
}

func runService(dataDir string, maxItems int, action string) error {
	abs, err := filepath.Abs(dataDir)
	if err != nil {
		return err
	}
	cfg := &service.Config{
		Name:        "stacklens-agent",
		DisplayName: "StackLens Edge Agent",
		Description: "Sends kiosk health to StackLens and runs its signed recovery commands.",
		Arguments:   []string{"run", "--data-dir", abs},
		Option: service.KeyValue{
			"Restart":                "always", // systemd
			"OnFailure":              "restart",
			"OnFailureDelayDuration": "5s", // Windows
			"KeepAlive":              true, // launchd
		},
	}
	s, err := service.New(&program{dataDir: abs, maxItems: maxItems}, cfg)
	if err != nil {
		return err
	}
	if action != "" {
		return service.Control(s, action)
	}
	return s.Run()
}
