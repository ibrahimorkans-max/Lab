// Package spool is the agent's buffer (INS-009): every message is in SQLite
// before the analyzer is told it arrived, and stays there until the Branch Node
// has accepted it. Writes are synchronous (synchronous=FULL), so an
// acknowledged frame survives a power cut.
package spool

import (
	"crypto/rand"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite"
)

// Message is one complete analyzer message waiting for the Branch Node.
type Message struct {
	Seq        int64
	ID         string
	Analyzer   string
	Protocol   string
	Raw        string
	ReceivedAt string
}

type Spool struct {
	db *sql.DB
}

// Open opens (or creates) the spool database in dir.
func Open(dir string) (*Spool, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	dsn := "file:" + filepath.ToSlash(filepath.Join(dir, "spool.db")) +
		"?_pragma=journal_mode(WAL)&_pragma=synchronous(FULL)&_pragma=busy_timeout(5000)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1) // one writer: SQLite serializes anyway, and this keeps order simple
	_, err = db.Exec(`
		create table if not exists message (
			seq integer primary key autoincrement,
			id text not null unique,
			analyzer text not null,
			protocol text not null,
			raw text not null,
			received_at text not null
		);
		create table if not exists partial (
			session text primary key,
			analyzer text not null,
			text text not null,
			at text not null
		);`)
	if err != nil {
		db.Close()
		return nil, err
	}
	return &Spool{db: db}, nil
}

func (s *Spool) Close() error { return s.db.Close() }

// NewID is a random UUID (v4) naming a message; the node stores each id once.
func NewID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

func now() string { return time.Now().UTC().Format(time.RFC3339Nano) }

// Add queues a complete message.
func (s *Spool) Add(analyzer, protocol, raw string) (Message, error) {
	m := Message{ID: NewID(), Analyzer: analyzer, Protocol: protocol, Raw: raw, ReceivedAt: now()}
	res, err := s.db.Exec(`insert into message (id, analyzer, protocol, raw, received_at) values (?, ?, ?, ?, ?)`, m.ID, m.Analyzer, m.Protocol, m.Raw, m.ReceivedAt)
	if err != nil {
		return m, err
	}
	m.Seq, _ = res.LastInsertId()
	return m, nil
}

// WritePartial durably records an ASTM session received so far (before its frame is acknowledged).
func (s *Spool) WritePartial(session, analyzer, text string) error {
	_, err := s.db.Exec(`insert into partial (session, analyzer, text, at) values (?, ?, ?, ?)
		on conflict (session) do update set text = excluded.text, at = excluded.at`, session, analyzer, text, now())
	return err
}

// Complete turns a finished ASTM session into a message, in one transaction.
func (s *Spool) Complete(session, analyzer, text string) (Message, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return Message{}, err
	}
	defer tx.Rollback()
	m := Message{ID: NewID(), Analyzer: analyzer, Protocol: "astm", Raw: text, ReceivedAt: now()}
	res, err := tx.Exec(`insert into message (id, analyzer, protocol, raw, received_at) values (?, ?, 'astm', ?, ?)`, m.ID, analyzer, text, m.ReceivedAt)
	if err != nil {
		return m, err
	}
	if _, err := tx.Exec(`delete from partial where session = ?`, session); err != nil {
		return m, err
	}
	m.Seq, _ = res.LastInsertId()
	return m, tx.Commit()
}

// RecoverPartials turns ASTM sessions cut off by a crash into messages: every
// record in them was acknowledged to the analyzer, so they must not be lost.
func (s *Spool) RecoverPartials() (int, error) {
	rows, err := s.db.Query(`select session, analyzer, text from partial order by at`)
	if err != nil {
		return 0, err
	}
	type p struct{ session, analyzer, text string }
	var all []p
	for rows.Next() {
		var x p
		if err := rows.Scan(&x.session, &x.analyzer, &x.text); err != nil {
			rows.Close()
			return 0, err
		}
		all = append(all, x)
	}
	rows.Close()
	n := 0
	for _, x := range all {
		if x.text == "" {
			_, _ = s.db.Exec(`delete from partial where session = ?`, x.session)
			continue
		}
		if _, err := s.Complete(x.session, x.analyzer, x.text); err != nil {
			return n, err
		}
		n++
	}
	return n, nil
}

// Oldest returns the next message to deliver, or nil when the spool is empty.
func (s *Spool) Oldest() (*Message, error) {
	var m Message
	err := s.db.QueryRow(`select seq, id, analyzer, protocol, raw, received_at from message order by seq limit 1`).
		Scan(&m.Seq, &m.ID, &m.Analyzer, &m.Protocol, &m.Raw, &m.ReceivedAt)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	return &m, err
}

// Remove drops a delivered message.
func (s *Spool) Remove(id string) error {
	_, err := s.db.Exec(`delete from message where id = ?`, id)
	return err
}

// Count is the number of messages waiting.
func (s *Spool) Count() int {
	var n int
	_ = s.db.QueryRow(`select count(*) from message`).Scan(&n)
	return n
}
