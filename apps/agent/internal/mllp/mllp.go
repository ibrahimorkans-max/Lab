// Package mllp implements the HL7 v2 Minimal Lower Layer Protocol: each message
// is wrapped as VT message FS CR, and segments inside are separated by CR.
package mllp

import (
	"bytes"
	"regexp"
	"strings"
	"time"
)

const (
	VT = 0x0b
	FS = 0x1c
	CR = 0x0d
)

// Wrap frames one message.
func Wrap(message string) []byte {
	out := append([]byte{VT}, message...)
	return append(out, FS, CR)
}

// Receiver collects complete messages from a byte stream.
type Receiver struct {
	OnMessage func(msg string)
	buf       []byte
}

// Feed gives the receiver every byte read from the link.
func (r *Receiver) Feed(chunk []byte) {
	r.buf = append(r.buf, chunk...)
	for {
		start := bytes.IndexByte(r.buf, VT)
		if start < 0 {
			r.buf = r.buf[:0]
			return
		}
		end := bytes.Index(r.buf[start:], []byte{FS, CR})
		if end < 0 {
			r.buf = append([]byte(nil), r.buf[start:]...)
			return
		}
		end += start
		msg := string(r.buf[start+1 : end])
		r.buf = append([]byte(nil), r.buf[end+2:]...)
		if r.OnMessage != nil {
			r.OnMessage(msg)
		}
	}
}

var segments = regexp.MustCompile(`\r\n?|\n`)

// AckFor is the commit acknowledgement for a received message (MSA|AA, or AE on
// error), echoing the sender's control id so the analyzer can match it.
func AckFor(message, code, text string) string {
	msh := "MSH|^~\\&"
	for _, s := range segments.Split(message, -1) {
		if strings.HasPrefix(s, "MSH") {
			msh = s
			break
		}
	}
	sep := "|"
	if len(msh) > 3 {
		sep = msh[3:4]
	}
	f := strings.Split(msh, sep)
	get := func(i int, def string) string {
		if i < len(f) && f[i] != "" {
			return f[i]
		}
		return def
	}
	// MSH fields: f[2] sending app, f[3] sending facility, f[4] receiving app, f[5] receiving facility, f[9] control id, f[11] version.
	now := time.Now().UTC().Format("20060102150405")
	header := strings.Join([]string{"MSH", get(1, "^~\\&"), get(4, "LIMS"), get(5, ""), get(2, ""), get(3, ""), now, "", "ACK", "ACK" + now, get(10, "P"), get(11, "2.5.1")}, sep)
	msa := "MSA" + sep + code + sep + get(9, "")
	if text != "" {
		msa += sep + text
	}
	return header + "\r" + msa + "\r"
}
