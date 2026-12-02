// Package link runs one analyzer connection: its transport, its protocol, and
// the spool. Incoming messages are stored before they are acknowledged; replies
// from the Branch Node (ASTM host-query answers) go back over the same link.
package link

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"go.bug.st/serial"

	"lims/agent/internal/astm"
	"lims/agent/internal/config"
	"lims/agent/internal/mllp"
	"lims/agent/internal/spool"
)

// Status is what the agent reports about one analyzer.
type Status struct {
	Code          string  `json:"code"`
	Connected     bool    `json:"connected"`
	LastMessageAt *string `json:"last_message_at"`
	Messages      int     `json:"messages"`
	Errors        int     `json:"errors"`
	LastError     *string `json:"last_error"`
}

type Link struct {
	Config    config.Analyzer
	spool     *spool.Spool
	onMessage func()

	mu       sync.Mutex
	status   Status
	conn     io.ReadWriteCloser
	receiver *astm.Receiver
	sender   *astm.Sender
	listener net.Listener
	stop     chan struct{}
	wg       sync.WaitGroup
}

func New(c config.Analyzer, sp *spool.Spool, onMessage func()) *Link {
	return &Link{Config: c, spool: sp, onMessage: onMessage, status: Status{Code: c.Code}, stop: make(chan struct{})}
}

func (l *Link) Status() Status {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.status
}

func (l *Link) fail(why string) {
	l.mu.Lock()
	l.status.Errors++
	l.status.LastError = &why
	l.mu.Unlock()
}

func (l *Link) received() {
	t := time.Now().UTC().Format(time.RFC3339)
	l.mu.Lock()
	l.status.Messages++
	l.status.LastMessageAt = &t
	l.mu.Unlock()
	if l.onMessage != nil {
		l.onMessage()
	}
}

func (l *Link) setConnected(on bool) {
	l.mu.Lock()
	l.status.Connected = on
	l.mu.Unlock()
}

// Start opens the transport. It returns once listening (server) or started (others).
func (l *Link) Start() error {
	t := l.Config.Transport
	switch t.Type {
	case "tcp-server":
		host := t.Host
		if host == "" {
			host = "0.0.0.0"
		}
		ln, err := net.Listen("tcp", net.JoinHostPort(host, fmt.Sprint(t.Port)))
		if err != nil {
			return err
		}
		l.listener = ln
		l.wg.Add(1)
		go func() {
			defer l.wg.Done()
			for {
				c, err := ln.Accept()
				if err != nil {
					return
				}
				// One analyzer per port: the newest connection wins.
				l.mu.Lock()
				if l.conn != nil {
					l.conn.Close()
				}
				l.mu.Unlock()
				l.wg.Add(1)
				go func() { defer l.wg.Done(); l.serve(c) }()
			}
		}()
	case "tcp-client":
		l.wg.Add(1)
		go func() {
			defer l.wg.Done()
			for {
				c, err := net.DialTimeout("tcp", net.JoinHostPort(t.Host, fmt.Sprint(t.Port)), 10*time.Second)
				if err != nil {
					l.fail(err.Error())
				} else {
					l.serve(c)
				}
				select {
				case <-l.stop:
					return
				case <-time.After(5 * time.Second):
				}
			}
		}()
	case "serial":
		mode := &serial.Mode{BaudRate: t.BaudRate, DataBits: 8, Parity: serial.NoParity, StopBits: serial.OneStopBit}
		if t.DataBits == 7 {
			mode.DataBits = 7
		}
		switch t.Parity {
		case "even":
			mode.Parity = serial.EvenParity
		case "odd":
			mode.Parity = serial.OddParity
		}
		if t.StopBits == 2 {
			mode.StopBits = serial.TwoStopBits
		}
		l.wg.Add(1)
		go func() {
			defer l.wg.Done()
			for {
				p, err := serial.Open(t.Path, mode)
				if err != nil {
					l.fail(err.Error())
				} else {
					l.serve(p)
				}
				select {
				case <-l.stop:
					return
				case <-time.After(5 * time.Second):
				}
			}
		}()
	case "folder":
		if err := os.MkdirAll(filepath.Join(t.Path, "processed"), 0o755); err != nil {
			return err
		}
		l.setConnected(true)
		l.wg.Add(1)
		go func() {
			defer l.wg.Done()
			for {
				l.scanFolder(t.Path)
				select {
				case <-l.stop:
					return
				case <-time.After(2 * time.Second):
				}
			}
		}()
	default:
		return fmt.Errorf("unknown transport %q", t.Type)
	}
	return nil
}

func (l *Link) Stop() {
	select {
	case <-l.stop:
		return
	default:
		close(l.stop)
	}
	l.mu.Lock()
	if l.listener != nil {
		l.listener.Close()
	}
	if l.conn != nil {
		l.conn.Close()
	}
	l.mu.Unlock()
	l.wg.Wait()
}

// SendRecords sends ASTM host-query answers and worklists to the analyzer (INS-008).
func (l *Link) SendRecords(records []string) error {
	l.mu.Lock()
	r, s := l.receiver, l.sender
	l.mu.Unlock()
	if l.Config.Protocol != "astm" || r == nil || s == nil {
		return fmt.Errorf("%s is not connected", l.Config.Code)
	}
	r.SetBusy(true)
	defer r.SetBusy(false)
	return s.Send(records)
}

// serve reads one connection until it closes.
func (l *Link) serve(c io.ReadWriteCloser) {
	l.mu.Lock()
	l.conn = c
	l.mu.Unlock()
	l.setConnected(true)
	defer func() {
		l.mu.Lock()
		if l.conn == c {
			l.conn = nil
			l.status.Connected = false
			l.receiver, l.sender = nil, nil
		}
		l.mu.Unlock()
		c.Close()
	}()
	w := &lockedWriter{w: c}
	var feed func([]byte)
	if l.Config.Protocol == "astm" {
		session := spool.NewID()
		recv := &astm.Receiver{
			Out:       w,
			Persist:   func(soFar string) error { return l.spool.WritePartial(session, l.Config.Code, soFar) },
			OnStart:   func() { session = spool.NewID() },
			OnProblem: l.fail,
			OnMessage: func(text string) {
				if _, err := l.spool.Complete(session, l.Config.Code, text); err != nil {
					// Every frame is already in the partial record; it is recovered at the next start.
					l.fail("could not complete a message: " + err.Error())
					return
				}
				l.received()
			},
		}
		send := &astm.Sender{Out: w}
		l.mu.Lock()
		l.receiver, l.sender = recv, send
		l.mu.Unlock()
		feed = func(b []byte) {
			send.Feed(b)
			recv.Feed(b)
		}
	} else {
		recv := &mllp.Receiver{OnMessage: func(msg string) {
			if _, err := l.spool.Add(l.Config.Code, "hl7", msg); err != nil {
				// Not stored: tell the analyzer, so it keeps the result and sends it again.
				_, _ = w.Write(mllp.Wrap(mllp.AckFor(msg, "AE", "Host could not store the message")))
				l.fail(err.Error())
				return
			}
			_, _ = w.Write(mllp.Wrap(mllp.AckFor(msg, "AA", "")))
			l.received()
		}}
		feed = recv.Feed
	}
	buf := make([]byte, 4096)
	for {
		n, err := c.Read(buf)
		if n > 0 {
			feed(append([]byte(nil), buf[:n]...))
		}
		if err != nil {
			if !errors.Is(err, io.EOF) && !errors.Is(err, net.ErrClosed) {
				l.fail(err.Error())
			}
			return
		}
	}
}

// scanFolder imports result files dropped by an analyzer (or its middleware).
func (l *Link) scanFolder(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		l.fail(err.Error())
		return
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || strings.HasSuffix(name, ".tmp") || strings.HasPrefix(name, ".") {
			continue
		}
		full := filepath.Join(dir, name)
		raw, err := os.ReadFile(full)
		if err != nil {
			l.fail(name + ": " + err.Error())
			continue
		}
		text := make([]rune, len(raw))
		for i, b := range raw {
			text[i] = rune(b) // latin1, byte for byte
		}
		if _, err := l.spool.Add(l.Config.Code, l.Config.Protocol, string(text)); err != nil {
			l.fail(name + ": " + err.Error())
			continue
		}
		_ = os.Rename(full, filepath.Join(dir, "processed", fmt.Sprintf("%d-%s", time.Now().UnixMilli(), name)))
		l.received()
	}
}

// lockedWriter serializes writes from the receiver (ACK/NAK) and the sender (frames).
type lockedWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (w *lockedWriter) Write(b []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.w.Write(b)
}
