// Package config reads the agent's JSON configuration (see agent.example.json).
package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
)

type Transport struct {
	Type     string `json:"type"` // tcp-server | tcp-client | serial | folder
	Host     string `json:"host,omitempty"`
	Port     int    `json:"port,omitempty"`
	Path     string `json:"path,omitempty"`
	BaudRate int    `json:"baudRate,omitempty"`
	DataBits int    `json:"dataBits,omitempty"`
	Parity   string `json:"parity,omitempty"` // none | even | odd
	StopBits int    `json:"stopBits,omitempty"`
}

type Analyzer struct {
	// The analyzer's code on the Branch Node (Instruments screen).
	Code      string    `json:"code"`
	Protocol  string    `json:"protocol"` // astm | hl7
	Transport Transport `json:"transport"`
}

type Printer struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Kind string `json:"kind"` // label | receipt
	Type string `json:"type"` // tcp | device
	Host string `json:"host,omitempty"`
	Port int    `json:"port,omitempty"`
	Path string `json:"path,omitempty"`
}

type Node struct {
	// The Branch Node's agent port, e.g. https://192.168.1.10:8443
	URL string `json:"url"`
}

type Config struct {
	Node    Node   `json:"node"`
	DataDir string `json:"data_dir"`
	// Optional: a local address (e.g. 127.0.0.1:7878) serving the agent's status as JSON.
	StatusAddr string     `json:"status_addr,omitempty"`
	Analyzers  []Analyzer `json:"analyzers"`
	Printers   []Printer  `json:"printers,omitempty"`
	// Timings for tests; defaults otherwise.
	ForwardIntervalMs int `json:"forward_interval_ms,omitempty"`
	PrintIntervalMs   int `json:"print_interval_ms,omitempty"`
}

func Load(path string) (*Config, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var c Config
	if err := json.Unmarshal(b, &c); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	return &c, c.Validate()
}

func (c *Config) Validate() error {
	if c.Node.URL == "" {
		return errors.New("node.url is required (the branch server's agent port, https://host:8443)")
	}
	if c.DataDir == "" {
		return errors.New("data_dir is required")
	}
	seen := map[string]bool{}
	for _, a := range c.Analyzers {
		if a.Code == "" || seen[a.Code] {
			return fmt.Errorf("analyzer code %q is missing or repeated", a.Code)
		}
		seen[a.Code] = true
		if a.Protocol != "astm" && a.Protocol != "hl7" {
			return fmt.Errorf("analyzer %s: protocol must be astm or hl7", a.Code)
		}
		switch a.Transport.Type {
		case "tcp-server", "tcp-client", "serial", "folder":
		default:
			return fmt.Errorf("analyzer %s: transport type %q is not known", a.Code, a.Transport.Type)
		}
	}
	for _, p := range c.Printers {
		if p.ID == "" || (p.Type != "tcp" && p.Type != "device") {
			return fmt.Errorf("printer %q: needs an id and type tcp or device", p.Name)
		}
	}
	return nil
}
