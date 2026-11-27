'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { FormEvent, useMemo, useState } from 'react';
import { Alert, Loading, useAction, useLoad } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { ageFrom, money, patientName, sexLabel } from '@/lib/format';
import { useSession } from '@/lib/session';

interface CatalogTest {
  code: string;
  name: string;
  department: string;
  specimen_type: string;
  container: string;
  status: string;
  tat_minutes: number;
  instructions?: string;
}
interface Catalog {
  number: number;
  currency: string;
  departments: { code: string; name: string }[];
  tests: CatalogTest[];
  profiles: { code: string; name: string; tests: string[] }[];
  prices: { kind: string; code: string; amount_minor: number; branch_code?: string; effective_from?: string; effective_to?: string }[];
}

function priceOf(c: Catalog, kind: string, code: string, branch: string | null): number | null {
  const now = Date.now();
  const live = c.prices.filter(
    (p) => p.kind === kind && p.code === code && (!p.effective_from || Date.parse(p.effective_from) <= now) &&
      (!p.effective_to || now < Date.parse(p.effective_to)) && (!p.branch_code || p.branch_code === branch),
  );
  return (live.find((p) => p.branch_code === branch) ?? live.find((p) => !p.branch_code))?.amount_minor ?? null;
}

/** UI-005: tests, priority, clinical facts; prices and containers shown before saving. */
export default function NewOrder() {
  const params = useSearchParams();
  const patientId = params.get('patient') ?? '';
  /** Coming from a booked appointment (APT-001): its tests are preselected, and the visit is completed with this order. */
  const appointmentId = params.get('appointment');
  const router = useRouter();
  const { me } = useSession();
  const patient = useLoad(() => api<{ id: string; mrn: string; given_name: string; family_name: string | null; sex: string; birth_date: string | null }>(`/patients/${patientId}`), [patientId]);
  const catalog = useLoad(() => api<Catalog>('/catalog'), []);
  const [selected, setSelected] = useState<string[]>(() => (params.get('tests') ?? '').split(',').map((t) => t.trim()).filter(Boolean));
  const [filter, setFilter] = useState('');
  const [priority, setPriority] = useState<'routine' | 'urgent' | 'stat'>('routine');
  const [doctor, setDoctor] = useState('');
  const [pregnant, setPregnant] = useState(false);
  const [fasting, setFasting] = useState('');
  const [notes, setNotes] = useState('');
  const [discountPct, setDiscountPct] = useState('');
  const [discountReason, setDiscountReason] = useState('');
  const [approver, setApprover] = useState<{ username: string; password: string } | null>(null);
  const { busy, error, run } = useAction();

  const c = catalog.data;
  const entries = useMemo(() => {
    if (!c) return [];
    const term = filter.trim().toLowerCase();
    const all = [
      ...c.profiles.map((p) => ({ kind: 'profile' as const, code: p.code, name: p.name, detail: `Panel: ${p.tests.join(', ')}`, active: true })),
      ...c.tests.map((t) => ({ kind: 'test' as const, code: t.code, name: t.name, detail: `${t.container}`, active: t.status === 'active' })),
    ];
    return all.filter((e) => !term || e.code.toLowerCase().includes(term) || e.name.toLowerCase().includes(term));
  }, [c, filter]);

  const summary = useMemo(() => {
    if (!c) return { lines: [], total: 0, containers: [] as string[], instructions: [] as string[] };
    const lines = selected.map((code) => {
      const kind = c.profiles.some((p) => p.code === code) ? 'profile' : 'test';
      const name = kind === 'profile' ? c.profiles.find((p) => p.code === code)!.name : c.tests.find((t) => t.code === code)!.name;
      return { code, name, price: priceOf(c, kind, code, me.branch_code) };
    });
    const testCodes = new Set(selected.flatMap((code) => c.profiles.find((p) => p.code === code)?.tests ?? [code]));
    const tests = c.tests.filter((t) => testCodes.has(t.code));
    return {
      lines,
      total: lines.reduce((s, l) => s + (l.price ?? 0), 0),
      containers: [...new Set(tests.map((t) => `${t.container} · ${t.specimen_type}`))],
      instructions: [...new Set(tests.map((t) => t.instructions).filter(Boolean) as string[])],
    };
  }, [c, selected, me.branch_code]);

  if (patient.loading || catalog.loading) return <Loading />;
  if (!patient.data || !c) return <Alert>{patient.error ?? catalog.error}</Alert>;
  const p = patient.data;

  const toggle = (code: string) => setSelected((s) => (s.includes(code) ? s.filter((x) => x !== code) : [...s, code]));
  const discount = Number(discountPct) > 0
    ? { percent: Number(discountPct), reason: discountReason.trim(), ...(approver?.username ? { approver } : {}) }
    : undefined;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const order = await run(async () => {
      try {
        return await api<{ id: string; warnings: { message: string }[] }>('/orders', {
        body: {
          patient_id: p.id, items: selected, priority, referring_doctor: doctor.trim() || undefined, discount,
          clinical: { ...(p.sex === 'F' ? { pregnant } : {}), ...(fasting ? { fasting_hours: Number(fasting) } : {}), ...(notes.trim() ? { notes: notes.trim() } : {}) },
        },
      });
      } catch (err) {
        // BIL-007: above the limit a supervisor confirms at the desk with their own password.
        if (err instanceof ApiError && err.code === 'discount_approval_required' && !approver) setApprover({ username: '', password: '' });
        throw err;
      }
    });
    if (order) {
      if (appointmentId) await api(`/appointments/${appointmentId}/complete`, { body: { order_id: order.id } }).catch(() => undefined);
      const warn = order.warnings.map((w) => w.message).join(' ');
      router.push(`/orders/view/?id=${order.id}${warn ? `&notice=${encodeURIComponent(warn)}` : ''}`);
    }
  };

  return (
    <form onSubmit={submit}>
      <div className="page-head">
        <div>
          <h1>New order</h1>
          <p>
            {patientName(p)} · <span className="mono">{p.mrn}</span> · {sexLabel(p.sex)} · {ageFrom(p.birth_date)}
          </p>
        </div>
      </div>
      <Alert>{error}</Alert>
      <div className="picker">
        <div className="card flush">
          <div className="card-head">
            <input aria-label="Find a test" placeholder="Find a test or panel by name or code" value={filter} onChange={(e) => setFilter(e.target.value)} autoFocus style={{ width: '100%' }} />
          </div>
          <div className="tests" role="group" aria-label="Tests and panels">
            {entries.map((t) => (
              <button type="button" key={t.code} className="test" aria-pressed={selected.includes(t.code)} disabled={!t.active} onClick={() => toggle(t.code)}>
                <span>
                  <strong className="mono">{t.code}</strong> {t.name}
                  <br />
                  <span className="small muted">{t.active ? t.detail : 'Temporarily unavailable'}</span>
                </span>
                <span className="mono small">{money(priceOf(c, t.kind, t.code, me.branch_code) ?? 0, c.currency)}</span>
              </button>
            ))}
          </div>
        </div>
        <div>
          <div className="card">
            <h2>Order</h2>
            {summary.lines.length === 0 ? (
              <p className="muted">Choose one or more tests.</p>
            ) : (
              <table className="data">
                <tbody>
                  {summary.lines.map((l) => (
                    <tr key={l.code}>
                      <td>{l.name}</td>
                      <td className="num">{l.price === null ? <span className="badge danger">No price</span> : money(l.price, c.currency)}</td>
                      <td><button type="button" className="ghost small" aria-label={`Remove ${l.name}`} onClick={() => toggle(l.code)}>✕</button></td>
                    </tr>
                  ))}
                  {Number(discountPct) > 0 && (
                    <tr><td>Discount {discountPct}%</td><td className="num">−{money(Math.round((summary.total * Number(discountPct)) / 100), c.currency)}</td><td /></tr>
                  )}
                  <tr><td><strong>Total</strong></td><td className="num"><strong>{money(summary.total - (Number(discountPct) > 0 ? Math.round((summary.total * Number(discountPct)) / 100) : 0), c.currency)}</strong></td><td /></tr>
                </tbody>
              </table>
            )}
            {summary.containers.length > 0 && (
              <>
                <h3 style={{ marginTop: 14 }}>Specimens to collect</h3>
                <ul style={{ margin: 0, paddingLeft: 18 }}>{summary.containers.map((x) => <li key={x}>{x}</li>)}</ul>
              </>
            )}
            {summary.instructions.length > 0 && <Alert kind="info">{summary.instructions.join(' ')}</Alert>}
          </div>
          <div className="card">
            <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
              <legend className="small" style={{ fontWeight: 600, color: 'var(--text-2)', marginBottom: 6 }}>Priority</legend>
              <div className="actions">
                {(['routine', 'urgent', 'stat'] as const).map((v) => (
                  <label key={v} className="check"><input type="radio" name="priority" checked={priority === v} onChange={() => setPriority(v)} /> {v === 'stat' ? 'STAT' : v[0].toUpperCase() + v.slice(1)}</label>
                ))}
              </div>
            </fieldset>
            <div className="form-grid" style={{ marginTop: 12 }}>
              <label className="field wide">Referring doctor<input value={doctor} onChange={(e) => setDoctor(e.target.value)} /></label>
              <label className="field">Fasting (hours)<input type="number" min={0} max={72} value={fasting} onChange={(e) => setFasting(e.target.value)} /></label>
              {p.sex === 'F' && (
                <label className="check" style={{ alignSelf: 'end' }}><input type="checkbox" checked={pregnant} onChange={(e) => setPregnant(e.target.checked)} /> Pregnant</label>
              )}
              <label className="field wide">Clinical notes<textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
              <label className="field">Discount (%)<input type="number" min={0} max={100} step="0.5" value={discountPct} onChange={(e) => setDiscountPct(e.target.value)} /></label>
              {Number(discountPct) > 0 && (
                <label className="field">Discount reason<input value={discountReason} onChange={(e) => setDiscountReason(e.target.value)} required minLength={3} /></label>
              )}
              {approver && Number(discountPct) > 0 && (
                <>
                  <label className="field">Supervisor username<input value={approver.username} onChange={(e) => setApprover({ ...approver, username: e.target.value })} autoComplete="off" required /></label>
                  <label className="field">Supervisor password<input type="password" value={approver.password} onChange={(e) => setApprover({ ...approver, password: e.target.value })} autoComplete="off" required /></label>
                </>
              )}
            </div>
          </div>
          <div className="actions" style={{ marginTop: 14, justifyContent: 'flex-end' }}>
            <button type="button" onClick={() => router.back()}>Cancel</button>
            <button className="primary" disabled={busy || !selected.length || summary.lines.some((l) => l.price === null)}>
              {busy ? 'Saving…' : 'Save order'}
            </button>
          </div>
        </div>
      </div>
    </form>
  );
}
