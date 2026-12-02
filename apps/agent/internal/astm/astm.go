// Package astm implements ASTM E1381 (CLSI LIS01-A2), the low-level protocol that
// carries ASTM E1394 records between an analyzer and a host:
//
//	establish:  ENQ  ->  ACK            (NAK = busy, try later)
//	transfer:   STX FN text ETB|ETX C1 C2 CR LF  ->  ACK | NAK
//	terminate:  EOT
//
// FN is the frame number 1..7 then 0, wrapping. C1C2 is the checksum: the sum of
// every byte from FN through ETB/ETX, modulo 256, as two upper-case hex digits.
// A record longer than 240 characters is split into intermediate (ETB) frames.
package astm

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"
)

const (
	ENQ = 0x05
	ACK = 0x06
	NAK = 0x15
	EOT = 0x04
	STX = 0x02
	ETX = 0x03
	ETB = 0x17
	CR  = 0x0d
	LF  = 0x0a

	MaxFrameText = 240
	MaxRetries   = 6
)

// Checksum of a frame body (FN through ETB/ETX).
func Checksum(body []byte) string {
	sum := 0
	for _, b := range body {
		sum = (sum + int(b)) % 256
	}
	return fmt.Sprintf("%02X", sum)
}

// Frame builds one frame. text must not contain STX, ETX or ETB.
func Frame(fn int, text string, last bool) []byte {
	end := byte(ETB)
	if last {
		end = ETX
	}
	body := append([]byte{byte('0' + fn%8)}, latin1(text)...)
	body = append(body, end)
	out := append([]byte{STX}, body...)
	out = append(out, Checksum(body)...)
	return append(out, CR, LF)
}

// FramesFor splits records into frames. Each record ends with CR; records longer
// than 240 characters continue in ETB frames, the last piece in an ETX frame.
func FramesFor(records []string) [][]byte {
	var out [][]byte
	fn := 1
	for _, rec := range records {
		text := rec
		if !strings.HasSuffix(text, "\r") {
			text += "\r"
		}
		for i := 0; i < len(text); i += MaxFrameText {
			end := i + MaxFrameText
			if end > len(text) {
				end = len(text)
			}
			out = append(out, Frame(fn, text[i:end], end >= len(text)))
			fn = (fn + 1) % 8
		}
	}
	return out
}

// latin1 keeps one byte per character, as the protocol is byte-oriented.
func latin1(s string) []byte {
	b := make([]byte, 0, len(s))
	for _, r := range s {
		if r > 0xff {
			r = '?'
		}
		b = append(b, byte(r))
	}
	return b
}

func fromLatin1(b []byte) string {
	r := make([]rune, len(b))
	for i, c := range b {
		r[i] = rune(c)
	}
	return string(r)
}

// Receiver is the host side of a link: it accepts sessions from the analyzer and
// reports each complete message (all records up to EOT) as one string of
// CR-separated records.
//
// Persist is called with everything received in the session so far, before each
// frame is acknowledged: once the analyzer has an ACK, the data is on disk
// (INS-009). If Persist fails, the frame is refused with NAK.
type Receiver struct {
	Out       io.Writer
	Persist   func(soFar string) error
	OnStart   func()
	OnMessage func(text string)
	OnProblem func(why string)

	mu         sync.Mutex
	receiving  bool
	buf        []byte
	records    strings.Builder
	partial    strings.Builder
	expectedFn int
	busy       bool
}

// SetBusy: while the host is sending (e.g. a query reply), incoming ENQs are refused with NAK.
func (r *Receiver) SetBusy(b bool) {
	r.mu.Lock()
	r.busy = b
	r.mu.Unlock()
}

func (r *Receiver) write(b ...byte) { _, _ = r.Out.Write(b) }

func (r *Receiver) problem(why string) {
	if r.OnProblem != nil {
		r.OnProblem(why)
	}
}

func (r *Receiver) startSession() {
	r.receiving = true
	r.records.Reset()
	r.partial.Reset()
	r.expectedFn = 1
	if r.OnStart != nil {
		r.OnStart()
	}
	r.write(ACK)
}

func (r *Receiver) finish() {
	if r.records.Len() > 0 && r.OnMessage != nil {
		r.OnMessage(r.records.String())
	}
	r.records.Reset()
	r.partial.Reset()
}

// Feed gives the receiver every byte read from the link.
func (r *Receiver) Feed(chunk []byte) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.buf = append(r.buf, chunk...)
	for len(r.buf) > 0 {
		b := r.buf[0]
		if !r.receiving {
			r.buf = r.buf[1:]
			if b == ENQ {
				if r.busy {
					r.write(NAK)
				} else {
					r.startSession()
				}
			}
			continue // anything else outside a session is noise
		}
		switch b {
		case EOT:
			r.buf = r.buf[1:]
			r.receiving = false
			r.finish()
			continue
		case ENQ:
			// A new session without EOT: the previous one is finished.
			r.buf = r.buf[1:]
			r.finish()
			r.startSession()
			continue
		case STX:
		default:
			r.buf = r.buf[1:]
			continue
		}
		lf := bytes.IndexByte(r.buf, LF)
		if lf < 0 {
			return // wait for the rest of the frame
		}
		raw := append([]byte(nil), r.buf[:lf+1]...)
		r.buf = r.buf[lf+1:]
		r.onFrame(raw)
	}
}

func (r *Receiver) onFrame(raw []byte) {
	// STX FN ... (ETX|ETB) C1 C2 CR LF
	if len(raw) < 7 {
		r.problem("malformed frame")
		r.write(NAK)
		return
	}
	term := len(raw) - 5
	end := raw[term]
	if (end != ETX && end != ETB) || raw[len(raw)-2] != CR {
		r.problem("malformed frame")
		r.write(NAK)
		return
	}
	body := raw[1 : term+1]
	sent := strings.ToUpper(string(raw[term+1 : term+3]))
	if want := Checksum(body); want != sent {
		r.problem(fmt.Sprintf("checksum mismatch (got %s, expected %s)", sent, want))
		r.write(NAK)
		return
	}
	fn := int(body[0] - '0')
	if fn == (r.expectedFn+7)%8 {
		// A retransmission of the frame already accepted (our ACK was lost): acknowledge, do not append again.
		r.write(ACK)
		return
	}
	if fn != r.expectedFn {
		r.problem(fmt.Sprintf("frame number %d, expected %d", fn, r.expectedFn))
		r.write(NAK)
		return
	}
	text := fromLatin1(body[1 : len(body)-1])
	if r.Persist != nil {
		if err := r.Persist(r.records.String() + r.partial.String() + text); err != nil {
			// Not on disk: the analyzer must keep the data and send this frame again.
			r.problem("could not store the frame: " + err.Error())
			r.write(NAK)
			return
		}
	}
	r.partial.WriteString(text)
	if end == ETX {
		r.records.WriteString(r.partial.String())
		r.partial.Reset()
	}
	r.expectedFn = (r.expectedFn + 1) % 8
	r.write(ACK)
}

// Sender sends records to the analyzer (host query replies, worklists) with the
// full handshake, retransmitting a NAKed frame up to six times (E1381 6.5.1.2).
type Sender struct {
	Out     io.Writer
	Timeout time.Duration

	mu      sync.Mutex
	waiting chan byte
}

// Feed gives the sender every byte the analyzer sends while a transfer is running.
func (s *Sender) Feed(chunk []byte) {
	s.mu.Lock()
	ch := s.waiting
	s.mu.Unlock()
	if ch == nil {
		return
	}
	for _, b := range chunk {
		if b == ACK || b == NAK || b == EOT || b == ENQ {
			select {
			case ch <- b:
			default:
			}
		}
	}
}

func (s *Sender) next() (byte, bool) {
	t := s.Timeout
	if t == 0 {
		t = 15 * time.Second
	}
	select {
	case b := <-s.waiting:
		return b, true
	case <-time.After(t):
		return 0, false
	}
}

var ErrContention = errors.New("contention: the analyzer wants to send first")

// Send runs one complete session: ENQ, the frames, EOT.
func (s *Sender) Send(records []string) error {
	s.mu.Lock()
	s.waiting = make(chan byte, 16)
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.waiting = nil
		s.mu.Unlock()
	}()
	established := false
	for attempt := 0; attempt < MaxRetries && !established; attempt++ {
		_, _ = s.Out.Write([]byte{ENQ})
		reply, ok := s.next()
		if ok && reply == ACK {
			established = true
		} else if ok && reply == ENQ {
			return ErrContention
		}
	}
	if !established {
		return errors.New("the analyzer did not accept the session")
	}
	defer func() { _, _ = s.Out.Write([]byte{EOT}) }()
	for _, f := range FramesFor(records) {
		sent := false
		for attempt := 0; attempt < MaxRetries && !sent; attempt++ {
			_, _ = s.Out.Write(f)
			reply, ok := s.next()
			if ok && reply == ACK {
				sent = true
			} else if ok && reply == EOT {
				return errors.New("the analyzer interrupted the transfer")
			}
		}
		if !sent {
			return errors.New("frame refused six times")
		}
	}
	return nil
}
