//go:build !windows

package main

import (
	"errors"

	"lims/agent/internal/config"
)

// On Linux the agent runs under systemd (deploy/lims-agent.service); there is nothing to install here.
func isWindowsService() bool               { return false }
func runService(*config.Config)            {}
func installService(string) error           { return errors.New("use the systemd unit: deploy/lims-agent.service") }
func removeService() error                  { return errors.New("use systemctl disable --now lims-agent") }
