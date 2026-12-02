// Package printing sends label and receipt jobs to printers attached to this
// agent (SPC-003). The agent pulls jobs from the Branch Node, so no inbound
// connection to the agent's computer is ever needed.
package printing

import (
	"encoding/base64"
	"fmt"
	"net"
	"os"
	"time"

	"lims/agent/internal/config"
	"lims/agent/internal/node"
)

type job struct {
	ID        string `json:"id"`
	PrinterID string `json:"printer_id"`
	Data      string `json:"data"`
	Encoding  string `json:"encoding"` // utf8 | base64
}

type Worker struct {
	client   *node.Client
	printers []config.Printer
	Printed  int
	LastErr  string
}

func New(c *node.Client, printers []config.Printer) *Worker {
	return &Worker{client: c, printers: printers}
}

// PollOnce claims waiting jobs, prints them and reports each one done or failed.
func (w *Worker) PollOnce() (int, error) {
	type reported struct {
		ID   string `json:"id"`
		Name string `json:"name"`
		Kind string `json:"kind"`
	}
	ps := make([]reported, 0, len(w.printers))
	for _, p := range w.printers {
		ps = append(ps, reported{p.ID, p.Name, p.Kind})
	}
	var out struct {
		Jobs []job `json:"jobs"`
	}
	if err := w.client.Post("/api/v1/instruments/print-jobs/claim", map[string]any{"printers": ps}, &out); err != nil {
		return 0, err
	}
	for _, j := range out.Jobs {
		var errText *string
		if err := w.print(j); err != nil {
			s := err.Error()
			errText = &s
			w.LastErr = s
		} else {
			w.Printed++
		}
		_ = w.client.Post(fmt.Sprintf("/api/v1/instruments/print-jobs/%s/done", j.ID), map[string]any{"error": errText}, nil)
	}
	return len(out.Jobs), nil
}

func (w *Worker) print(j job) error {
	var p *config.Printer
	for i := range w.printers {
		if w.printers[i].ID == j.PrinterID {
			p = &w.printers[i]
		}
	}
	if p == nil {
		return fmt.Errorf("printer %s is not attached to this agent", j.PrinterID)
	}
	data := []byte(j.Data)
	if j.Encoding == "base64" {
		var err error
		if data, err = base64.StdEncoding.DecodeString(j.Data); err != nil {
			return err
		}
	}
	if p.Type == "device" {
		// A USB or shared printer exposed as a device or share path (e.g. \\.\USB001, /dev/usb/lp0).
		return os.WriteFile(p.Path, data, 0o644)
	}
	port := p.Port
	if port == 0 {
		port = 9100
	}
	c, err := net.DialTimeout("tcp", net.JoinHostPort(p.Host, fmt.Sprint(port)), 10*time.Second)
	if err != nil {
		return err
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(10 * time.Second))
	if _, err := c.Write(data); err != nil {
		return err
	}
	if tc, ok := c.(*net.TCPConn); ok {
		_ = tc.CloseWrite()
	}
	return nil
}
