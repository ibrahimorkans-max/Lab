'use client';

import { FormEvent, useRef, useState } from 'react';
import { api, messageOf } from '@/lib/api';
import { patientName, PatientSnapshot } from '@/lib/format';

interface Received {
  accession_no: string;
  container: string;
  priority: string;
  patient_snapshot: PatientSnapshot;
  tests: { test_code: string; cancelled: boolean }[];
}

interface LogEntry {
  at: Date;
  scan: string;
  ok: boolean;
  text: string;
  stat?: boolean;
}

/**
 * UI-007 / SPC-009: continuous scanning at lab reception. Each scan is received
 * immediately and listed with pass or fail; no dialog interrupts the next scan.
 */
export default function ReceivePage() {
  const [scan, setScan] = useState('');
  const [log, setLog] = useState<LogEntry[]>([]);
  const input = useRef<HTMLInputElement>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const code = scan.trim();
    if (!code) return;
    setScan('');
    input.current?.focus();
    try {
      const s = await api<Received>('/specimens/receive', { body: { accession: code } });
      const tests = s.tests.filter((t) => !t.cancelled).map((t) => t.test_code).join(', ');
      add({ at: new Date(), scan: code, ok: true, text: `${patientName(s.patient_snapshot)} · ${s.container} · ${tests}`, stat: s.priority === 'stat' });
    } catch (err) {
      add({ at: new Date(), scan: code, ok: false, text: messageOf(err) });
    }
  };
  const add = (entry: LogEntry) => setLog((l) => [entry, ...l].slice(0, 50));
  const okCount = log.filter((l) => l.ok).length;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Reception</h1>
          <p>Scan each tube as it arrives. Problems are listed in red; keep scanning.</p>
        </div>
        <span className="badge ok">{okCount} received</span>
      </div>
      <div className="card flush" style={{ maxWidth: 820 }}>
        <form onSubmit={submit} className="card-head">
          <label className="sr-only" htmlFor="rscan">Barcode</label>
          <input id="rscan" ref={input} className="scan" placeholder="Scan barcode" value={scan} onChange={(e) => setScan(e.target.value)} autoFocus style={{ flex: 1 }} />
        </form>
        <ul className="scanlog" aria-live="polite">
          {log.map((l, i) => (
            <li key={i} className={l.ok ? '' : 'fail'}>
              <span className="mono">{l.scan}</span>
              <span>{l.ok ? l.text : <strong>{l.text}</strong>}</span>
              <span className="small muted nowrap">
                {l.stat && <span className="prio-stat">STAT · </span>}
                {l.ok ? 'Received' : 'Not received'} · {l.at.toLocaleTimeString()}
              </span>
            </li>
          ))}
          {!log.length && <li className="muted" style={{ display: 'block' }}>Scanned tubes appear here.</li>}
        </ul>
      </div>
    </>
  );
}
