'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { FormEvent, KeyboardEvent, useEffect, useMemo, useState } from 'react';
import { Alert, Flag, Loading, Status, useAction, useLoad } from '@/components/ui';
import { NotSaved } from '@/components/Degraded';
import { api, isQueued, Queued } from '@/lib/api';
import { ageFrom, intervalText, PatientSnapshot, patientName, sexLabel } from '@/lib/format';
import { useSession } from '@/lib/session';

interface Parameter {
  code: string;
  name: string;
  type: 'numeric' | 'text' | 'coded' | 'calculated';
  unit: string | null;
  decimals: number | null;
  coded_values: string[] | null;
  formula: string | null;
}
interface Result {
  id: string;
  parameter_code: string;
  status: string;
  value_numeric: number | null;
  value_text: string | null;
  flag: string | null;
  critical: boolean;
  interval: { low?: number; high?: number; note?: string } | null;
  delta: { previous: number; change: number; change_pct: number | null; exceeded: boolean } | null;
  note: string | null;
  amended: boolean;
}
interface Item {
  id: string;
  test_code: string;
  test_name: string;
  status: string;
  approval_mode: 'technical' | 'medical';
  cancelled: boolean;
  parameters: Parameter[];
  results: Result[];
}
interface Order {
  id: string;
  order_no: string;
  priority: string;
  patient_snapshot: PatientSnapshot;
  clinical: { pregnant?: boolean };
  items: Item[];
}

const show = (r: Result | undefined, p: Parameter) =>
  r?.value_numeric !== null && r?.value_numeric !== undefined ? (p.decimals !== null ? r.value_numeric.toFixed(p.decimals) : String(r.value_numeric)) : (r?.value_text ?? '');

/** UI-009: enter, verify, reject or amend one test's results. */
export default function ResultsPage() {
  const params = useSearchParams();
  const router = useRouter();
  const orderId = params.get('order') ?? '';
  const itemId = params.get('item') ?? '';
  const { can } = useSession();
  const { data: order, error, reload } = useLoad(() => api<Order>(`/orders/${orderId}`), [orderId]);
  const item = order?.items.find((i) => i.id === itemId);
  const byCode = useMemo(() => new Map(item?.results.map((r) => [r.parameter_code, r]) ?? []), [item]);
  const [values, setValues] = useState<Record<string, string>>({});
  const [amending, setAmending] = useState(false);
  const [reason, setReason] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const action = useAction();

  useEffect(() => {
    if (!item) return;
    setValues(Object.fromEntries(item.parameters.filter((p) => p.type !== 'calculated').map((p) => [p.code, show(byCode.get(p.code), p)])));
    setAmending(false);
    setReason('');
  }, [item, byCode]);

  if (!order) return error ? <Alert>{error}</Alert> : <Loading />;
  if (!item) return <Alert>This test is not on the order.</Alert>;

  const snap = order.patient_snapshot;
  const editable = (p: Parameter) => {
    const s = byCode.get(p.code)?.status;
    if (p.type === 'calculated') return false;
    if (amending) return s === 'authorized';
    return !s || s === 'pending' || s === 'entered';
  };
  const changed = item.parameters.filter((p) => editable(p) && values[p.code] !== show(byCode.get(p.code), p) && values[p.code] !== '');

  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    setMessage(null);
    const payload = Object.fromEntries(changed.map((p) => [p.code, p.type === 'numeric' ? Number(values[p.code]) : values[p.code]]));
    if (!Object.keys(payload).length) return;
    const res = await action.run(() =>
      amending
        ? api(`/order-items/${item.id}/amend`, { body: { values: payload, reason } })
        : api<{ critical_result_ids: string[] } | Queued>(`/order-items/${item.id}/results`, {
          body: { values: payload },
          // Degraded mode: entry (not amendment) may wait on this computer; critical checks run when it reaches the server.
          offline: { kind: 'results', label: `Results for ${item.test_name}`, ref: item.id },
        }),
    );
    if (isQueued(res)) {
      setMessage('Saved on this computer only. It is sent, and checked for critical values, when the branch server is back.');
      return;
    }
    if (res) {
      const criticals = (res as { critical_result_ids?: string[] }).critical_result_ids ?? [];
      setMessage(criticals.length ? `Saved. ${criticals.length} critical value(s): notify the clinician and record it under Critical values.` : 'Saved.');
      await reload();
    }
  };
  const verify = async () => {
    setMessage(null);
    const res = await action.run(() => api(`/order-items/${item.id}/verify`, { method: 'POST' }));
    if (res) {
      setMessage(item.approval_mode === 'technical' ? 'Verified and released.' : 'Verified. Waiting for pathologist sign-off.');
      await reload();
    }
  };
  const reject = async () => {
    const why = window.prompt('Reason for rerun:');
    if (!why || why.trim().length < 3) return;
    if (await action.run(() => api(`/order-items/${item.id}/reject`, { body: { reason: why.trim() } }))) await reload();
  };

  /** Enter moves to the next field; Ctrl+Enter saves. */
  const onKey = (e: KeyboardEvent<HTMLInputElement | HTMLSelectElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) return void save();
    const fields = [...document.querySelectorAll<HTMLElement>('[data-entry]')];
    const next = fields[fields.indexOf(e.currentTarget) + 1];
    if (next) next.focus();
    else void save();
  };

  const statuses = item.results.map((r) => r.status);
  const canVerify = can('result:verify') && statuses.includes('entered') && !changed.length;
  const anyAuthorized = statuses.includes('authorized');
  const others = order.items.filter((i) => !i.cancelled && i.id !== item.id);

  return (
    <form onSubmit={save}>
      <div className="page-head">
        <div>
          <h1><span className="mono">{item.test_code}</span> {item.test_name}</h1>
          <p>
            {patientName(snap)} · {sexLabel(snap.sex)} · {ageFrom(snap.birth_date)}{order.clinical.pregnant ? ' · pregnant' : ''} ·{' '}
            <Link href={`/orders/view/?id=${order.id}`} className="mono">{order.order_no}</Link> · <Status value={item.status} /> <NotSaved refId={item.id} />
          </p>
        </div>
        {others.length > 0 && (
          <label className="field">
            Other tests on this order
            <select value="" onChange={(e) => e.target.value && router.push(`/results/?order=${order.id}&item=${e.target.value}`)}>
              <option value="">Go to…</option>
              {others.map((i) => <option key={i.id} value={i.id}>{i.test_code} · {i.status.replace(/_/g, ' ')}</option>)}
            </select>
          </label>
        )}
      </div>
      <Alert kind={message?.includes('critical') ? 'warn' : 'ok'}>{message}</Alert>
      <Alert>{action.error}</Alert>
      {amending && <Alert kind="warn">Amending authorized results. The changed results return to "verified" and need sign-off again; the next report will be a corrected report.</Alert>}

      <div className="card flush">
        <table className="data entry">
          <thead>
            <tr><th>Parameter</th><th>Result</th><th>Unit</th><th>Flag</th><th>Reference interval</th><th>Previous</th><th>Status</th></tr>
          </thead>
          <tbody>
            {item.parameters.map((p) => {
              const r = byCode.get(p.code);
              const can_edit = editable(p);
              return (
                <tr key={p.code} className={`${p.type === 'calculated' ? 'calculated' : ''} ${can_edit ? '' : 'locked'}`}>
                  <td>
                    {p.name} <span className="muted small mono">{p.code}</span>
                    {p.type === 'calculated' && <div className="small muted">Calculated: {p.formula}</div>}
                    {r?.note && <div className="small muted">{r.note}</div>}
                  </td>
                  <td>
                    {p.type === 'calculated' ? (
                      <strong className="mono">{show(r, p) || '—'}</strong>
                    ) : p.type === 'coded' ? (
                      <select data-entry aria-label={p.name} value={values[p.code] ?? ''} disabled={!can_edit} onChange={(e) => setValues({ ...values, [p.code]: e.target.value })} onKeyDown={onKey}>
                        <option value="" />
                        {p.coded_values?.map((v) => <option key={v} value={v}>{v}</option>)}
                      </select>
                    ) : (
                      <input
                        data-entry
                        aria-label={p.name}
                        inputMode={p.type === 'numeric' ? 'decimal' : 'text'}
                        value={values[p.code] ?? ''}
                        disabled={!can_edit}
                        onChange={(e) => setValues({ ...values, [p.code]: e.target.value })}
                        onKeyDown={onKey}
                        style={p.type === 'text' ? { width: 260, textAlign: 'left' } : undefined}
                      />
                    )}
                  </td>
                  <td>{p.unit ?? ''}</td>
                  <td><Flag flag={r?.flag} />{r?.amended && <span className="badge" style={{ marginLeft: 4 }}>amended</span>}</td>
                  <td className="nowrap">{intervalText(r?.interval, p.decimals)}{r?.interval?.note && <div className="small muted">{r.interval.note}</div>}</td>
                  <td className="small nowrap">
                    {r?.delta ? (
                      <span style={r.delta.exceeded ? { color: 'var(--danger)', fontWeight: 600 } : undefined}>
                        {r.delta.previous} ({r.delta.change > 0 ? '+' : ''}{r.delta.change}{r.delta.change_pct !== null ? `, ${r.delta.change_pct}%` : ''}){r.delta.exceeded && ' · delta check'}
                      </span>
                    ) : <span className="muted">—</span>}
                  </td>
                  <td>{r ? <Status value={r.status} /> : <span className="muted">—</span>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {amending && (
        <div className="card" style={{ marginTop: 14 }}>
          <label className="field">Reason for amendment (required)<input value={reason} onChange={(e) => setReason(e.target.value)} required minLength={3} /></label>
        </div>
      )}

      <div className="actions" style={{ marginTop: 14 }}>
        {(can('result:enter') || amending) && (
          <button className="primary" disabled={action.busy || !changed.length || (amending && reason.trim().length < 3)}>
            {amending ? 'Save amendment' : 'Save results'} <span className="small" style={{ opacity: 0.8 }}>Ctrl+Enter</span>
          </button>
        )}
        {canVerify && <button disabled={action.busy} onClick={verify} type="button">{item.approval_mode === 'technical' ? 'Verify and release' : 'Verify'}</button>}
        {can('result:verify') && statuses.some((s) => s === 'entered' || s === 'verified') && (
          <button type="button" className="ghost" disabled={action.busy} onClick={reject}>Reject for rerun</button>
        )}
        {can('result:amend') && anyAuthorized && !amending && (
          <button type="button" className="ghost" onClick={() => setAmending(true)}>Amend authorized results…</button>
        )}
        {amending && <button type="button" className="ghost" onClick={() => setAmending(false)}>Cancel amendment</button>}
      </div>
    </form>
  );
}
