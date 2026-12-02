package spool

import "testing"

func raws(t *testing.T, s *Spool) []string {
	t.Helper()
	var out []string
	rows, err := s.db.Query(`select raw from message order by seq`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var r string
		_ = rows.Scan(&r)
		out = append(out, r)
	}
	return out
}

func eq(a []string, b ...string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// INS-009: order survives a restart, and a session cut off mid-way is recovered.
func TestOrderRestartAndRecovery(t *testing.T) {
	dir := t.TempDir()
	a, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = a.Add("XN1", "astm", "one")
	_, _ = a.Add("XN1", "astm", "two")
	_ = a.WritePartial("sess-1", "XN1", "H|\\^&\rR|1|^^^NA|140\r")
	a.Close() // the agent stopped

	b, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if got := raws(t, b); !eq(got, "one", "two") {
		t.Fatalf("after restart %q", got)
	}
	if n, err := b.RecoverPartials(); err != nil || n != 1 {
		t.Fatalf("recovered %d %v", n, err)
	}
	if got := raws(t, b); !eq(got, "one", "two", "H|\\^&\rR|1|^^^NA|140\r") {
		t.Fatalf("after recovery %q", got)
	}
	m, _ := b.Oldest()
	_ = b.Remove(m.ID)
	if m2, _ := b.Oldest(); m2.Raw != "two" || b.Count() != 2 {
		t.Fatalf("oldest %q count %d", m2.Raw, b.Count())
	}
	// Completing a session removes its partial in the same transaction.
	_ = b.WritePartial("sess-2", "XN1", "H")
	if _, err := b.Complete("sess-2", "XN1", "H\rL|1\r"); err != nil {
		t.Fatal(err)
	}
	if n, _ := b.RecoverPartials(); n != 0 {
		t.Fatal("a completed session was recovered again")
	}
}
