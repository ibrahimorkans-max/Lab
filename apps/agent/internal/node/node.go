// Package node talks to the Branch Node's agent port over mutual TLS (INS-001).
// The agent trusts only the node's own CA (pinned at enrolment); the node trusts
// only the client certificate it issued to this agent.
package node

import (
	"bytes"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	keyFile  = "agent.key"
	certFile = "agent.crt"
	caFile   = "ca.pem"
)

// Client is an HTTPS client that presents the agent's certificate.
type Client struct {
	base string
	http *http.Client
}

// verifyAgainst checks the server's chain against the pinned CA only. The host
// name is not checked: the CA is private to this node, and LAN addresses change.
func verifyAgainst(roots *x509.CertPool) func(tls.ConnectionState) error {
	return func(cs tls.ConnectionState) error {
		if len(cs.PeerCertificates) == 0 {
			return errors.New("the branch server sent no certificate")
		}
		inter := x509.NewCertPool()
		for _, c := range cs.PeerCertificates[1:] {
			inter.AddCert(c)
		}
		_, err := cs.PeerCertificates[0].Verify(x509.VerifyOptions{Roots: roots, Intermediates: inter, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}})
		if err != nil {
			return fmt.Errorf("the branch server's certificate is not from its agent CA: %w", err)
		}
		return nil
	}
}

// NewClient loads the agent's key, certificate and the node CA from dataDir.
func NewClient(baseURL, dataDir string) (*Client, error) {
	cert, err := tls.LoadX509KeyPair(filepath.Join(dataDir, certFile), filepath.Join(dataDir, keyFile))
	if err != nil {
		return nil, fmt.Errorf("this agent is not enrolled (run: lims-agent enroll): %w", err)
	}
	caPem, err := os.ReadFile(filepath.Join(dataDir, caFile))
	if err != nil {
		return nil, err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(caPem) {
		return nil, errors.New("ca.pem holds no certificate")
	}
	tr := &http.Transport{
		TLSClientConfig: &tls.Config{
			Certificates:       []tls.Certificate{cert},
			InsecureSkipVerify: true, // replaced by VerifyConnection against the pinned CA
			VerifyConnection:   verifyAgainst(roots),
			MinVersion:         tls.VersionTLS12,
		},
		MaxIdleConnsPerHost: 4,
		IdleConnTimeout:     60 * time.Second,
	}
	return &Client{base: strings.TrimRight(baseURL, "/"), http: &http.Client{Transport: tr, Timeout: 15 * time.Second}}, nil
}

// StatusError is an HTTP answer other than 2xx.
type StatusError struct {
	Code int
	Body string
}

func (e *StatusError) Error() string { return fmt.Sprintf("branch server answered %d: %s", e.Code, e.Body) }

// Post sends JSON and decodes the JSON answer into out (unless nil or 204).
func (c *Client) Post(path string, body, out any) error {
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	res, err := c.http.Post(c.base+path, "application/json", bytes.NewReader(b))
	if err != nil {
		return err
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(res.Body, 4<<20))
	if res.StatusCode/100 != 2 {
		s := string(data)
		if len(s) > 300 {
			s = s[:300]
		}
		return &StatusError{Code: res.StatusCode, Body: s}
	}
	if out == nil || res.StatusCode == http.StatusNoContent {
		return nil
	}
	return json.Unmarshal(data, out)
}

// Enroll exchanges a one-time code for a certificate. It generates the agent's
// key here; only a certificate request leaves this computer. The code ends with
// the node CA's SHA-256 fingerprint, which pins the CA before anything is sent.
func Enroll(baseURL, dataDir, code string) (agentID string, err error) {
	parts := strings.Split(strings.TrimSpace(code), ".")
	if len(parts) != 2 || len(parts[1]) != 64 {
		return "", errors.New("the enrolment code is not complete; copy it again from the Instruments screen")
	}
	pin := strings.ToLower(parts[1])
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return "", err
	}
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return "", err
	}
	host, _ := os.Hostname()
	csrDer, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{Subject: pkix.Name{CommonName: "lims-agent " + host}}, key)
	if err != nil {
		return "", err
	}
	// The node sends its CA with its certificate. The handshake fails, before the code
	// is sent, unless that CA is the one pinned in the code and it signed the server's certificate.
	tr := &http.Transport{TLSClientConfig: &tls.Config{
		InsecureSkipVerify: true, // replaced by the pinned check below
		MinVersion:         tls.VersionTLS12,
		VerifyConnection: func(cs tls.ConnectionState) error {
			for _, c := range cs.PeerCertificates {
				sum := sha256.Sum256(c.Raw)
				if hex.EncodeToString(sum[:]) == pin {
					roots := x509.NewCertPool()
					roots.AddCert(c)
					return verifyAgainst(roots)(cs)
				}
			}
			return errors.New("this server is not the branch server named in the enrolment code")
		},
	}}
	cl := &http.Client{Transport: tr, Timeout: 30 * time.Second}
	body, _ := json.Marshal(map[string]string{"code": strings.TrimSpace(code), "csr_pem": string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: csrDer})), "hostname": host})
	res, err := cl.Post(strings.TrimRight(baseURL, "/")+"/api/v1/instruments/agents/enroll", "application/json", bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode/100 != 2 {
		return "", &StatusError{Code: res.StatusCode, Body: string(data)}
	}
	var out struct {
		AgentID        string `json:"agent_id"`
		CertificatePem string `json:"certificate_pem"`
		CaPem          string `json:"ca_pem"`
	}
	if err := json.Unmarshal(data, &out); err != nil {
		return "", err
	}
	// Pin: the CA the node returned must be the one named in the code, and must have signed our certificate
	// and the server certificate this connection used.
	caBlock, _ := pem.Decode([]byte(out.CaPem))
	if caBlock == nil {
		return "", errors.New("the branch server returned no CA")
	}
	sum := sha256.Sum256(caBlock.Bytes)
	if hex.EncodeToString(sum[:]) != pin {
		return "", errors.New("the branch server's CA does not match the enrolment code: not enrolling")
	}
	ca, err := x509.ParseCertificate(caBlock.Bytes)
	if err != nil {
		return "", err
	}
	roots := x509.NewCertPool()
	roots.AddCert(ca)
	if res.TLS == nil || len(res.TLS.PeerCertificates) == 0 {
		return "", errors.New("the enrolment did not use TLS")
	}
	if _, err := res.TLS.PeerCertificates[0].Verify(x509.VerifyOptions{Roots: roots, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}); err != nil {
		return "", fmt.Errorf("the server is not the branch server named in the code: %w", err)
	}
	certBlock, _ := pem.Decode([]byte(out.CertificatePem))
	if certBlock == nil {
		return "", errors.New("the branch server returned no certificate")
	}
	cert, err := x509.ParseCertificate(certBlock.Bytes)
	if err != nil {
		return "", err
	}
	if _, err := cert.Verify(x509.VerifyOptions{Roots: roots, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}); err != nil {
		return "", fmt.Errorf("the issued certificate does not chain to the CA: %w", err)
	}
	keyPem := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})
	if err := os.WriteFile(filepath.Join(dataDir, keyFile), keyPem, 0o600); err != nil {
		return "", err
	}
	if err := os.WriteFile(filepath.Join(dataDir, certFile), []byte(out.CertificatePem), 0o644); err != nil {
		return "", err
	}
	if err := os.WriteFile(filepath.Join(dataDir, caFile), []byte(out.CaPem), 0o644); err != nil {
		return "", err
	}
	return out.AgentID, nil
}
