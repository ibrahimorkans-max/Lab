package mllp

import (
	"strings"
	"testing"
)

const oru = "MSH|^~\\&|BC-5000|Mindray|LIS|LAB|20261127101500||ORU^R01|MSG00042|P|2.3.1\rPID|1||KHI-000001\rOBR|1|KHI260000001\rOBX|1|NM|WBC||7.2|10^9/L|4.0-10.0|N|||F\r"

func TestChunksAndTwoInOneRead(t *testing.T) {
	var got []string
	r := &Receiver{OnMessage: func(m string) { got = append(got, m) }}
	stream := append(Wrap(oru), Wrap(strings.Replace(oru, "MSG00042", "MSG00043", 1))...)
	r.Feed(stream[:10])
	r.Feed(stream[10:120])
	r.Feed(stream[120:])
	if len(got) != 2 || !strings.Contains(got[1], "MSG00043") || got[0] != oru {
		t.Fatalf("got %q", got)
	}
}

func TestAckEchoesControlID(t *testing.T) {
	seg := strings.Split(AckFor(oru, "AA", ""), "\r")
	msh := strings.Split(seg[0], "|")
	if msh[8] != "ACK" || msh[2] != "LIS" || seg[1] != "MSA|AA|MSG00042" {
		t.Fatalf("ack %q", seg)
	}
	if !strings.HasSuffix(strings.Split(AckFor(oru, "AE", "full"), "\r")[1], "|full") {
		t.Fatal("error text missing")
	}
}
