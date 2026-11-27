'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { Alert, Empty, Flag, Loading, Priority, Status, useAction, useLoad } from '@/components/ui';
import { api } from '@/lib/api';
import { ageFrom, intervalText, PatientSnapshot, patientName, sexLabel } from '@/lib/format';
import { useSession } from '@/lib/session';

interface QueueRow {
  order_id: string;
  order_no: string;
  priority: string;
  patient_snapshot: PatientSnapshot;
  order_item_id: string;
  test_code: string;
  test_name: string;
  critical: boolean;
  delta_exceeded: boolean | null;
}
interface Order {
  id: string;
  order_no: string;
  patient_snapshot: PatientSnapshot;
  clinical: { pregnant?: boolean; notes?: string };
  referring_doctor: string | null;
  items: {
    id: string;
    test_code: string;
    test_name: string;
    status: string;
    cancelled: boolean;
    parameters: { code: string; name: string; unit: string | null; decimals: number | null }[];
    results: {
      parameter_code: string;
      status: string;
      value_numeric: number | null;
      value_text: string | null;
      flag: string | null;
      critical: boolean;
      interval: { low?: number; high?: number } | null;
      delta: { previous: number; change: number; exceeded: boolean } | null;
      amended: boolean;
      comment: string | null;
    }[];
  }[];
}

/**
 * UI-010 / AUT-001..004: verified tests waiting for medical authorization,
 * critical and delta-flagged first. Signing asks for the password again.
 */
export default function SignoffPage() {
  const { me } = useSession();
  const queue = useLoad(() => api<{ items: QueueRow[] }>('/results/queue'), []);
  const orders = useMemo(() => {
    const m = new Map<string, QueueRow[]>();
    for (const r of queue.data?.items ?? []) m.set(r.order_id, [...(m.get(r.order_id) ?? []), r]);
    return [...m.values()];
  }, [queue.data]);
  const [selectedOrder, setSelectedOrder] = useState<string | null>(null);
  const current = selectedOrder ?? orders[0]?.[0].order_id ?? null;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Sign-off</h1>
          <p>Verified results waiting for medical authorization.</p>
        </div>
        {me.mode === 'node' && me.tenant_settings?.offline_authorization === false && (
          <span className="badge">Offline sign-off is disabled for this lab</span>
        )}
      </div>
      <Alert>{queue.error}</Alert>
      {!queue.data ? (
        <Loading />
      ) : !orders.length ? (
        <div className="card"><Empty>Nothing is waiting for sign-off.</Empty></div>
      ) : (
        <div className="picker" style={{ gridTemplateColumns: '300px 1fr' }}>
          <div className="card flush">
            <div className="card-head"><h2>Queue ({orders.length})</h2></div>
            <div className="tests">
              {orders.map((rows) => {
                const r = rows[0];
                return (
                  <button key={r.order_id} className="test" aria-pressed={current === r.order_id} onClick={() => setSelectedOrder(r.order_id)}>
                    <span>
                      <strong>{patientName(r.patient_snapshot)}</strong> <Priority value={r.priority} />
                      <br />
                      <span className="small muted">{rows.map((x) => x.test_code).join(', ')}</span>
                    </span>
                    <span>
                      {rows.some((x) => x.critical) && <span className="flag HH">Critical</span>}
                      {rows.some((x) => x.delta_exceeded) && <span className="badge warn" style={{ marginLeft: 4 }}>Δ</span>}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          {current && <Review key={current} orderId={current} onDone={() => { setSelectedOrder(null); queue.reload(); }} />}
        </div>
      )}
    </>
  );
}

function Review({ orderId, onDone }: { orderId: string; onDone: () => void }) {
  const { data: o, error } = useLoad(() => api<Order>(`/orders/${orderId}`), [orderId]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const action = useAction();
  const ready = o?.items.filter((i) => !i.cancelled && i.status === 'verified') ?? [];

  useEffect(() => setPicked(new Set(ready.map((i) => i.id))), [o]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!o) return error ? <Alert>{error}</Alert> : <Loading />;

  const authorize = async () => {
    const ok = await action.run(() => api('/results/authorize', { body: { order_item_ids: [...picked] } }));
    if (ok) onDone();
  };
  const reject = async (itemId: string) => {
    const why = window.prompt('Reason for rerun:');
    if (why && why.trim().length >= 3 && (await action.run(() => api(`/order-items/${itemId}/reject`, { body: { reason: why.trim() } })))) onDone();
  };
  const snap = o.patient_snapshot;

  return (
    <div>
      <div className="card">
        <div className="actions" style={{ justifyContent: 'space-between' }}>
          <div>
            <h2 style={{ margin: 0 }}>{patientName(snap)}</h2>
            <span className="muted">
              {sexLabel(snap.sex)} · {ageFrom(snap.birth_date)}{o.clinical.pregnant ? ' · pregnant' : ''} · <Link href={`/orders/view/?id=${o.id}`} className="mono">{o.order_no}</Link>
              {o.referring_doctor && ` · ${o.referring_doctor}`}
            </span>
            {o.clinical.notes && <div className="small" style={{ marginTop: 4 }}>Clinical notes: {o.clinical.notes}</div>}
          </div>
          <button className="primary" disabled={!picked.size || action.busy} onClick={authorize}>
            Authorize {picked.size} test{picked.size === 1 ? '' : 's'}
          </button>
        </div>
      </div>
      <Alert>{action.error}</Alert>
      {o.items.filter((i) => !i.cancelled).map((i) => {
        const byCode = new Map(i.results.map((r) => [r.parameter_code, r]));
        const selectable = i.status === 'verified';
        return (
          <div className="card flush" key={i.id} style={{ marginTop: 14 }}>
            <div className="card-head">
              <label className="check">
                {selectable && (
                  <input
                    type="checkbox"
                    checked={picked.has(i.id)}
                    onChange={(e) => {
                      const next = new Set(picked);
                      if (e.target.checked) next.add(i.id);
                      else next.delete(i.id);
                      setPicked(next);
                    }}
                  />
                )}
                <strong className="mono">{i.test_code}</strong> {i.test_name}
              </label>
              <span className="actions"><Status value={i.status} />{selectable && <button className="small ghost" onClick={() => reject(i.id)}>Reject for rerun</button>}</span>
            </div>
            <table className="data">
              <thead><tr><th>Parameter</th><th className="num">Result</th><th>Unit</th><th>Flag</th><th>Reference</th><th>Previous</th></tr></thead>
              <tbody>
                {i.parameters.map((p) => {
                  const r = byCode.get(p.code);
                  if (!r) return null;
                  const value = r.value_numeric !== null ? (p.decimals !== null ? r.value_numeric.toFixed(p.decimals) : String(r.value_numeric)) : (r.value_text ?? '—');
                  return (
                    <tr key={p.code}>
                      <td>{p.name}{r.amended && <span className="badge" style={{ marginLeft: 4 }}>amended</span>}{r.comment && <div className="small muted">{r.comment}</div>}</td>
                      <td className="num"><strong>{value}</strong></td>
                      <td>{p.unit ?? ''}</td>
                      <td><Flag flag={r.flag} /></td>
                      <td className="nowrap">{intervalText(r.interval, p.decimals)}</td>
                      <td className="small nowrap" style={r.delta?.exceeded ? { color: 'var(--danger)', fontWeight: 600 } : undefined}>
                        {r.delta ? `${r.delta.previous} (${r.delta.change > 0 ? '+' : ''}${r.delta.change})${r.delta.exceeded ? ' · delta check' : ''}` : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        );
      })}
    </div>
  );
}
