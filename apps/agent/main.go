// lims-agent: the Device Agent (INS-001). It runs next to the analyzers and label
// printers, as a Windows service or a systemd unit, and talks only to its Branch
// Node, over mutual TLS.
//
//	lims-agent enroll  -node https://192.168.1.10:8443 -code <code> -data C:\ProgramData\LIMS\agent
//	lims-agent run     -config agent.json
//	lims-agent install -config agent.json      (Windows: registers the service)
//	lims-agent remove                          (Windows: removes the service)
//	lims-agent version
package main

import (
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	"lims/agent/internal/agent"
	"lims/agent/internal/config"
	"lims/agent/internal/node"
)

var version = "dev"

func main() {
	log.SetFlags(log.LstdFlags | log.Lmsgprefix)
	log.SetPrefix("lims-agent: ")
	if len(os.Args) < 2 {
		usage()
	}
	switch os.Args[1] {
	case "enroll":
		fs := flag.NewFlagSet("enroll", flag.ExitOnError)
		nodeURL := fs.String("node", "", "the branch server's agent port, e.g. https://192.168.1.10:8443")
		code := fs.String("code", "", "the one-time enrolment code from the Instruments screen")
		data := fs.String("data", "", "the agent's data folder (key, certificates, spool)")
		_ = fs.Parse(os.Args[2:])
		if *nodeURL == "" || *code == "" || *data == "" {
			fs.Usage()
			os.Exit(2)
		}
		id, err := node.Enroll(*nodeURL, *data, *code)
		if err != nil {
			log.Fatalf("enrolment failed: %v", err)
		}
		fmt.Printf("Enrolled as agent %s. Certificate and key are in %s.\n", id, *data)
	case "run":
		cfg := loadConfig(os.Args[2:])
		if isWindowsService() {
			runService(cfg)
			return
		}
		a := start(cfg)
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
		<-sig
		log.Print("stopping")
		a.Stop()
	case "install":
		cfg := loadConfig(os.Args[2:])
		_ = cfg
		path, _ := filepath.Abs(configPath(os.Args[2:]))
		if err := installService(path); err != nil {
			log.Fatal(err)
		}
		fmt.Println("Service installed and started.")
	case "remove":
		if err := removeService(); err != nil {
			log.Fatal(err)
		}
		fmt.Println("Service removed.")
	case "version":
		fmt.Println(version)
	default:
		usage()
	}
}

func usage() {
	fmt.Fprintln(os.Stderr, "usage: lims-agent enroll|run|install|remove|version [flags]")
	os.Exit(2)
}

func configPath(args []string) string {
	fs := flag.NewFlagSet("run", flag.ExitOnError)
	p := fs.String("config", "agent.json", "configuration file")
	_ = fs.Parse(args)
	return *p
}

func loadConfig(args []string) *config.Config {
	cfg, err := config.Load(configPath(args))
	if err != nil {
		log.Fatal(err)
	}
	return cfg
}

func start(cfg *config.Config) *agent.Agent {
	a, err := agent.New(cfg)
	if err != nil {
		log.Fatal(err)
	}
	if err := a.Start(); err != nil {
		log.Fatal(err)
	}
	log.Printf("running: %d analyzer(s), %d printer(s), forwarding to %s", len(cfg.Analyzers), len(cfg.Printers), cfg.Node.URL)
	return a
}
