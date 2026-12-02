// Package agent runs every analyzer link, the forwarder and the print worker.
package agent

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/http"
	"sync"
	"time"

	"lims/agent/internal/config"
	"lims/agent/internal/link"
	"lims/agent/internal/node"
	"lims/agent/internal/printing"
	"lims/agent/internal/spool"
)

type Agent struct {
	cfg     *config.Config
	Spool   *spool.Spool
	client  *node.Client
	links   []*link.Link
	printer *printing.Worker
	kick    chan struct{}
	stop    chan struct{}
	wg      sync.WaitGroup
	status  *http.Server

	mu        sync.Mutex
	delivered int
	lastError string
}

// New opens the spool and the mutual-TLS client. The agent must be enrolled.
func New(cfg *config.Config) (*Agent, error) {
	sp, err := spool.Open(cfg.DataDir)
	if err != nil {
		return nil, err
	}
	cl, err := node.NewClient(cfg.Node.URL, cfg.DataDir)
	if err != nil {
		sp.Close()
		return nil, err
	}
	a := &Agent{cfg: cfg, Spool: sp, client: cl, kick: make(chan struct{}, 1), stop: make(chan struct{})}
	for _, ac := range cfg.Analyzers {
		a.links = append(a.links, link.New(ac, sp, a.Kick))
	}
	if len(cfg.Printers) > 0 {
		a.printer = printing.New(cl, cfg.Printers)
	}
	return a, nil
}

// Kick asks the forwarder to deliver now.
func (a *Agent) Kick() {
	select {
	case a.kick <- struct{}{}:
	default:
	}
}

func (a *Agent) Start() error {
	// Sessions cut off by a crash were acknowledged frame by frame: recover them first.
	if n, err := a.Spool.RecoverPartials(); err != nil {
		return err
	} else if n > 0 {
		log.Printf("recovered %d message(s) interrupted by a stop", n)
	}
	for _, l := range a.links {
		if err := l.Start(); err != nil {
			a.Stop()
			return err
		}
	}
	a.wg.Add(1)
	go a.forwardLoop()
	if a.printer != nil {
		a.wg.Add(1)
		go a.printLoop()
	}
	if a.cfg.StatusAddr != "" {
		if err := a.serveStatus(a.cfg.StatusAddr); err != nil {
			a.Stop()
			return err
		}
	}
	return nil
}

func (a *Agent) Stop() {
	select {
	case <-a.stop:
		return
	default:
		close(a.stop)
	}
	if a.status != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = a.status.Shutdown(ctx)
		cancel()
	}
	for _, l := range a.links {
		l.Stop()
	}
	a.wg.Wait()
	a.Spool.Close()
}

// forwardLoop delivers the spool oldest first. A message leaves the spool only
// after the node stored it; on failure it waits (2 s doubling to 1 min) and tries
// the same message again. The node knows each message id, so one delivered twice
// (lost answer) is stored once.
func (a *Agent) forwardLoop() {
	defer a.wg.Done()
	interval := time.Duration(a.cfg.ForwardIntervalMs) * time.Millisecond
	if interval == 0 {
		interval = time.Second
	}
	failures := 0
	for {
		if err := a.flush(); err != nil {
			failures++
			a.setError(err.Error())
		} else {
			failures = 0
		}
		wait := interval
		if failures > 0 {
			wait = 2 * time.Second << min(failures-1, 5)
			if wait > time.Minute {
				wait = time.Minute
			}
			if interval < time.Second {
				wait = interval * time.Duration(1<<min(failures-1, 5))
			}
		}
		select {
		case <-a.stop:
			return
		case <-a.kick:
			if failures > 0 {
				// A new message does not shorten the backoff: the node is still unreachable.
				select {
				case <-a.stop:
					return
				case <-time.After(wait):
				}
			}
		case <-time.After(wait):
		}
	}
}

type answer struct {
	Status string   `json:"status"`
	Reply  []string `json:"reply"`
}

func (a *Agent) flush() error {
	for {
		select {
		case <-a.stop:
			return nil
		default:
		}
		m, err := a.Spool.Oldest()
		if err != nil || m == nil {
			return err
		}
		var ans answer
		err = a.client.Post("/api/v1/instruments/messages", map[string]string{
			"message_id": m.ID, "analyzer_code": m.Analyzer, "protocol": m.Protocol, "raw": m.Raw, "received_at": m.ReceivedAt,
		}, &ans)
		if err != nil {
			return err
		}
		if err := a.Spool.Remove(m.ID); err != nil {
			return err
		}
		a.mu.Lock()
		a.delivered++
		a.mu.Unlock()
		if len(ans.Reply) > 0 {
			// INS-008: answer the analyzer's host query over its own link.
			if l := a.link(m.Analyzer); l != nil {
				go func(l *link.Link, rec []string) {
					if err := l.SendRecords(rec); err != nil {
						a.setError("reply to " + l.Config.Code + " failed: " + err.Error())
					}
				}(l, ans.Reply)
			}
		}
	}
}

func (a *Agent) printLoop() {
	defer a.wg.Done()
	interval := time.Duration(a.cfg.PrintIntervalMs) * time.Millisecond
	if interval == 0 {
		interval = 2 * time.Second
	}
	for {
		if _, err := a.printer.PollOnce(); err != nil {
			a.printer.LastErr = err.Error()
		}
		select {
		case <-a.stop:
			return
		case <-time.After(interval):
		}
	}
}

func (a *Agent) link(code string) *link.Link {
	for _, l := range a.links {
		if l.Config.Code == code {
			return l
		}
	}
	return nil
}

func (a *Agent) setError(s string) {
	a.mu.Lock()
	a.lastError = s
	a.mu.Unlock()
}

// Status is what the local status endpoint reports.
type Status struct {
	Analyzers []link.Status `json:"analyzers"`
	Queued    int           `json:"queued"`
	Delivered int           `json:"delivered"`
	LastError *string       `json:"last_error"`
	Printed   int           `json:"printed"`
}

func (a *Agent) Status() Status {
	s := Status{Queued: a.Spool.Count()}
	for _, l := range a.links {
		s.Analyzers = append(s.Analyzers, l.Status())
	}
	a.mu.Lock()
	s.Delivered = a.delivered
	if a.lastError != "" {
		e := a.lastError
		s.LastError = &e
	}
	a.mu.Unlock()
	if a.printer != nil {
		s.Printed = a.printer.Printed
	}
	return s
}

// serveStatus answers GET /status with JSON, on a local address only.
func (a *Agent) serveStatus(addr string) error {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	if ip := net.ParseIP(host); host != "localhost" && (ip == nil || !ip.IsLoopback()) {
		return errors.New("status_addr must be a loopback address (it is not authenticated)")
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/status", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("content-type", "application/json")
		_ = json.NewEncoder(w).Encode(a.Status())
	})
	a.status = &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = a.status.Serve(ln) }()
	return nil
}
