package astm

import (
	"bytes"
	"strings"
	"sync"
	"testing"
	"time"
)

type sink struct {
	mu   sync.Mutex
	out  []byte
	onW  func([]byte)
	logs *[]string
}

func (s *sink) Write(b []byte) (int, error) {
	s.mu.Lock()
	s.out = append(s.out, b...)
	if s.logs != nil {
		switch b[0] {
		case ACK:
			*s.logs = append(*s.logs, "out:ACK")
		case NAK:
			*s.logs = append(*s.logs, "out:NAK")
		}
	}
	f := s.onW
	s.mu.Unlock()
	if f != nil {
		f(append([]byte(nil), b...))
	}
	return len(b), nil
}

func (s *sink) last() byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.out[len(s.out)-1]
}

func TestChecksumAndFrame(t *testing.T) {
	// "1" + "H|\^&" + CR + ETX = 485 = 0x1E5 -> "E5"
	if got := Checksum(append([]byte("1H|\\^&\r"), ETX)); got != "E5" {
		t.Fatalf("checksum %s", got)
	}
	want := append(append([]byte{STX}, []byte("1H|\\^&\r")...), ETX, 'E', '5', CR, LF)
	if !bytes.Equal(Frame(1, "H|\\^&\r", true), want) {
		t.Fatalf("frame %q", Frame(1, "H|\\^&\r", true))
	}
}

func TestLongRecordsAndFrameNumbers(t *testing.T) {
	long := "R|1|^^^GLU|" + strings.Repeat("9", 600)
	frames := FramesFor([]string{"H|\\^&", "P|1", "O|1", long, "L|1|N"})
	var kinds, fns []string
	for _, f := range frames {
		if f[len(f)-5] == ETB {
			kinds = append(kinds, "ETB")
		} else {
			kinds = append(kinds, "ETX")
		}
		fns = append(fns, string(f[1]))
		if len(f) > 247 {
			t.Fatalf("frame too long: %d", len(f))
		}
	}
	if strings.Join(kinds, ",") != "ETX,ETX,ETX,ETB,ETB,ETX,ETX" || strings.Join(fns, "") != "1234567" {
		t.Fatalf("kinds %v fns %v", kinds, fns)
	}
	nine := make([]string, 9)
	for i := range nine {
		nine[i] = "X"
	}
	if FramesFor(nine)[7][1] != '0' {
		t.Fatal("frame number did not wrap 7 -> 0")
	}
}

func newReceiver() (*Receiver, *sink, *[]string, *[]string) {
	logs := &[]string{}
	msgs := &[]string{}
	s := &sink{logs: logs}
	r := &Receiver{Out: s, Persist: func(soFar string) error {
		*logs = append(*logs, "persist")
		return nil
	}, OnMessage: func(m string) { *msgs = append(*msgs, m) }}
	return r, s, logs, msgs
}

func TestSessionPersistsBeforeEachAck(t *testing.T) {
	r, _, logs, msgs := newReceiver()
	r.Feed([]byte{ENQ})
	r.Feed(bytes.Join(FramesFor([]string{"H|\\^&", "R|1|^^^NA|139|mmol/L", "L|1|N"}), nil))
	if len(*msgs) != 0 {
		t.Fatal("message before EOT")
	}
	r.Feed([]byte{EOT})
	if len(*msgs) != 1 || (*msgs)[0] != "H|\\^&\rR|1|^^^NA|139|mmol/L\rL|1|N\r" {
		t.Fatalf("messages %q", *msgs)
	}
	// logs: out:ACK (session), then persist, out:ACK per frame (INS-009)
	for i, l := range (*logs)[1:] {
		if l == "out:ACK" && (*logs)[i] != "persist" {
			t.Fatalf("frame acknowledged before it was stored: %v", *logs)
		}
	}
}

func TestNakAndRetransmission(t *testing.T) {
	r, s, _, msgs := newReceiver()
	r.Feed([]byte{ENQ})
	good := Frame(1, "H|\\^&\r", true)
	bad := append([]byte(nil), good...)
	bad[3] = 'A'
	r.Feed(bad)
	if s.last() != NAK {
		t.Fatal("corrupt frame not NAKed")
	}
	r.Feed(good)
	r.Feed(good) // our ACK was lost; the analyzer repeats frame 1
	if s.last() != ACK {
		t.Fatal("repeat not ACKed")
	}
	r.Feed(Frame(2, "L|1|N\r", true))
	r.Feed([]byte{EOT})
	if len(*msgs) != 1 || (*msgs)[0] != "H|\\^&\rL|1|N\r" {
		t.Fatalf("messages %q", *msgs)
	}
	r.Feed([]byte{ENQ})
	r.Feed(Frame(3, "H\r", true))
	if s.last() != NAK {
		t.Fatal("out-of-sequence frame not NAKed")
	}
}

func TestSplitReadsAndBusy(t *testing.T) {
	r, _, _, msgs := newReceiver()
	long := "R|1|^^^X|" + strings.Repeat("5", 500)
	all := append([]byte{ENQ}, bytes.Join(FramesFor([]string{"H|\\^&", long, "L|1|N"}), nil)...)
	all = append(all, EOT)
	for i := 0; i < len(all); i += 7 {
		end := min(i+7, len(all))
		r.Feed(all[i:end])
	}
	if len(*msgs) != 1 || (*msgs)[0] != "H|\\^&\r"+long+"\rL|1|N\r" {
		t.Fatalf("messages %q", *msgs)
	}
	r2, s2, _, _ := newReceiver()
	r2.SetBusy(true)
	r2.Feed([]byte{ENQ})
	if s2.last() != NAK {
		t.Fatal("busy host accepted a session")
	}
}

func TestPersistFailureNaks(t *testing.T) {
	s := &sink{}
	var got []string
	fail := true
	r := &Receiver{Out: s, Persist: func(string) error {
		if fail {
			return bytes.ErrTooLarge
		}
		return nil
	}, OnMessage: func(m string) { got = append(got, m) }}
	r.Feed([]byte{ENQ})
	f := Frame(1, "H|\\^&\r", true)
	r.Feed(f)
	if s.last() != NAK {
		t.Fatal("frame acknowledged although it could not be stored")
	}
	fail = false
	r.Feed(f)
	r.Feed([]byte{EOT})
	if len(got) != 1 || got[0] != "H|\\^&\r" {
		t.Fatalf("got %q", got)
	}
}

func TestLossyLine(t *testing.T) {
	var msgs []string
	var mu sync.Mutex
	corrupt := 2
	var sender *Sender
	receiver := &Receiver{OnMessage: func(m string) { mu.Lock(); msgs = append(msgs, m); mu.Unlock() }}
	receiver.Out = &sink{onW: func(b []byte) { go sender.Feed(b) }}
	sender = &Sender{Timeout: 2 * time.Second, Out: &sink{onW: func(b []byte) {
		if b[0] == STX && corrupt > 0 {
			corrupt--
			b[2] ^= 0xff
		}
		receiver.Feed(b)
	}}}
	if err := sender.Send([]string{"H|\\^&", "O|1|KHI260000001||^^^GLU", "L|1|N"}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	if len(msgs) != 1 || msgs[0] != "H|\\^&\rO|1|KHI260000001||^^^GLU\rL|1|N\r" {
		t.Fatalf("messages %q", msgs)
	}
}

func TestSenderGivesUp(t *testing.T) {
	var sender *Sender
	sender = &Sender{Timeout: 300 * time.Millisecond, Out: &sink{onW: func([]byte) { go sender.Feed([]byte{NAK}) }}}
	err := sender.Send([]string{"H|\\^&"})
	if err == nil || !strings.Contains(err.Error(), "did not accept") {
		t.Fatalf("err %v", err)
	}
}
