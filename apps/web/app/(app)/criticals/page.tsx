'use client';

import { FormEvent, useEffect, useState } from 'react';
import { Alert, Empty, Flag, Loading, useAction, useLoad } from '@/components/ui';
import { api } from '@/lib/api';
import { PatientSnapshot, patientName, time } from '@/lib/format';
import { useSession } from '@/lib/session';

interface Critical {
  id: string;
  value: string;
  flag: string;
  parameter_name: string;
  order_no: string;
  patient_snapshot: PatientSnapshot;
  created_at: string;
  minutes_open: number;
  notified_person: string | null;
  notified_at: string | null;
  read_back: boolean | null;
}

/** RES-009: critical values need a documented call-back within 30 minutes. */
export default function CriticalsPage() {
  const { me, can } = useSession();
  const [tab, setTab] = useState<'open' | 'acknowledged'>('open');
  const list = useLoad(() => api<{ items: Critical[] }>(`/criticals?status=${tab}`), [tab]);
  const { reload } = list;
  useEffect(() => {
    const t = setInterval(() => reload(), 15_000);
    return () => clearInterval(t);
  }, [reload]);
  const canAck = can('result:critical_ack') && me.mode === 'node';

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Critical values</h1>
          <p>Phone the responsible clinician, ask them to read the value back, then record it here.</p>
        </div>
        <div className="actions" role="tablist">
          <button role="tab" aria-selected={tab === 'open'} className={tab === 'open' ? 'primary' : ''} onClick={() => setTab('open')}>Open</button>
          <button role="tab" aria-selected={tab === 'acknowledged'} className={tab === 'acknowledged' ? 'primary' : ''} onClick={() => setTab('acknowledged')}>Acknowledged</button>
        </div>
      </div>
      <Alert>{list.error}</Alert>
      <div className="card flush">
        {!list.data ? (
          <Loading />
        ) : !list.data.items.length ? (
          <Empty>{tab === 'open' ? 'No open critical values.' : 'None yet.'}</Empty>
        ) : (
          <table className="data">
            <thead>
              <tr><th>Patient</th><th>Order</th><th>Result</th><th>{tab === 'open' ? 'Open for' : 'Notified'}</th><th>{tab === 'open' ? 'Record call-back' : 'Read back'}</th></tr>
            </thead>
            <tbody>
              {list.data.items.map((c) => (
                <tr key={c.id}>
                  <td>{patientName(c.patient_snapshot)}<div className="small muted mono">{c.patient_snapshot.mrn}</div></td>
                  <td className="mono">{c.order_no}</td>
                  <td>{c.parameter_name} <strong>{c.value}</strong> <Flag flag={c.flag} /></td>
                  {tab === 'open' ? (
                    <>
                      <td className={c.minutes_open >= 30 ? 'prio-stat' : ''}>{c.minutes_open} min{c.minutes_open >= 30 && ' · overdue'}</td>
                      <td>{canAck ? <AckForm id={c.id} onDone={reload} /> : <span className="muted">On the branch server</span>}</td>
                    </>
                  ) : (
                    <>
                      <td>{c.notified_person}<div className="small muted">{time(c.notified_at)}</div></td>
                      <td>{c.read_back ? 'Yes' : 'No'}</td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}

function AckForm({ id, onDone }: { id: string; onDone: () => void }) {
  const [person, setPerson] = useState('');
  const [readBack, setReadBack] = useState(false);
  const { busy, error, run } = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (await run(() => api(`/criticals/${id}/acknowledge`, { body: { notified_person: person.trim(), read_back: readBack } }))) onDone();
  };
  return (
    <form onSubmit={submit} className="actions">
      <input aria-label="Person notified" placeholder="Who was told (name, role)" value={person} onChange={(e) => setPerson(e.target.value)} required minLength={2} />
      <label className="check"><input type="checkbox" checked={readBack} onChange={(e) => setReadBack(e.target.checked)} /> Read back</label>
      <button className="small primary" disabled={busy}>Save</button>
      {error && <span className="small" style={{ color: 'var(--danger)' }}>{error}</span>}
    </form>
  );
}
