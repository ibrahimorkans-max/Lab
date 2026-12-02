'use client';

import { useState } from 'react';
import { Alert, Dialog, Empty, Loading, useAction, useLoad } from '@/components/ui';
import { api } from '@/lib/api';
import { time } from '@/lib/format';

interface Entry {
  id: string; seq: number; node_id: string; branch_code: string | null; user_id: string | null; user_name: string | null; action: string;
  record_type: string | null; record_id: string | null; before: unknown; after: unknown; reason: string | null; local_time: string; server_time: string; hash: string;
}

const AREAS: [string, string][] = [
  ['', 'Everything'], ['user.', 'Users'], ['tenant.', 'Lab settings'], ['catalog.', 'Catalog'], ['patient.', 'Patients'], ['order.', 'Orders'],
  ['specimen.', 'Specimens'], ['result.', 'Results'], ['report.', 'Reports'], ['payment.', 'Payments'], ['invoice.', 'Invoices'], ['shift.', 'Cash shifts'],
  ['stock.', 'Stock'], ['appointment.', 'Appointments'], ['portal.', 'Patient portal'], ['sync.', 'Sync'],
];

/** AUD-001..: who did what, when. The trail is hash-chained; tampering breaks the chain. */
export default function AuditPage() {
  const [action, setAction] = useState('');
  const [record, setRecord] = useState('');
  const [items, setItems] = useState<Entry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [open, setOpen] = useState<Entry | null>(null);
  const query = (c?: string | null) => `/audit?${new URLSearchParams({ limit: '50', ...(action ? { action } : {}), ...(record.trim() ? { record_id: record.trim() } : {}), ...(c ? { before_seq: c } : {}) })}`;
  const first = useLoad(async () => {
    const r = await api<{ items: Entry[]; next_cursor: string | null }>(query());
    setItems(r.items);
    setCursor(r.next_cursor);
    return r;
  }, [action, record]);
  const more = useAction();
  const verify = useAction();
  const [chain, setChain] = useState<{ intact: boolean; broken_at_seq: number | null } | null>(null);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Audit log</h1>
          <p>Every change, by whom and when. Entries are chained by hash, so a deleted or edited entry is detected.</p>
        </div>
        <button onClick={async () => { const r = await verify.run(() => api<{ intact: boolean; broken_at_seq: number | null }>('/audit/verify')); if (r) setChain(r); }} disabled={verify.busy}>Check the chain</button>
      </div>
      {chain && (chain.intact ? <Alert kind="ok">The audit chain is intact.</Alert> : <Alert>The audit chain is broken at entry {chain.broken_at_seq}. Contact support.</Alert>)}
      <Alert>{verify.error ?? more.error ?? first.error}</Alert>
      <div className="btn-row" style={{ marginBottom: 12 }}>
        <label className="field">Area<select value={action} onChange={(e) => setAction(e.target.value)}>{AREAS.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
        <label className="field">Record id<input value={record} onChange={(e) => setRecord(e.target.value)} placeholder="Paste an id" style={{ width: 300 }} /></label>
      </div>
      <div className="card flush">
        {first.loading && !items.length ? <Loading /> : !items.length ? <Empty>Nothing recorded.</Empty> : (
          <table className="data">
            <thead><tr><th>When</th><th>Who</th><th>What</th><th>Branch</th><th>Reason</th></tr></thead>
            <tbody>
              {items.map((e) => (
                <tr key={e.id} className="clickable" onClick={() => setOpen(e)}>
                  <td className="nowrap">{time(e.local_time)}</td>
                  <td>{e.user_name ?? <span className="muted">system</span>}</td>
                  <td><span className="mono small">{e.action}</span>{e.record_type && <div className="small muted">{e.record_type}</div>}</td>
                  <td className="small">{e.branch_code ?? '—'}</td>
                  <td className="small">{e.reason ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {cursor && (
        <button style={{ marginTop: 10 }} disabled={more.busy} onClick={async () => {
          const r = await more.run(() => api<{ items: Entry[]; next_cursor: string | null }>(query(cursor)));
          if (r) { setItems([...items, ...r.items]); setCursor(r.next_cursor); }
        }}>Show older</button>
      )}
      {open && (
        <Dialog title={open.action} onClose={() => setOpen(null)} wide>
          <div className="body">
            <p className="small">{time(open.local_time)} on the device · received {time(open.server_time)} · {open.user_name ?? 'system'} · entry {open.seq} of node <span className="mono">{open.node_id.slice(0, 8)}</span></p>
            {open.record_id && <p className="small">Record <span className="mono">{open.record_type} {open.record_id}</span></p>}
            {open.reason && <p><b>Reason:</b> {open.reason}</p>}
            <div className="grid-2">
              <div><h3>Before</h3><pre className="json">{open.before ? JSON.stringify(open.before, null, 2) : '—'}</pre></div>
              <div><h3>After</h3><pre className="json">{open.after ? JSON.stringify(open.after, null, 2) : '—'}</pre></div>
            </div>
            <p className="small muted mono">hash {open.hash}</p>
          </div>
          <footer><button onClick={() => setOpen(null)}>Close</button></footer>
        </Dialog>
      )}
    </>
  );
}
