'use client';

import { useSearchParams } from 'next/navigation';
import { FormEvent, ReactNode, Suspense, useCallback, useEffect, useState } from 'react';
import { API_BASE } from '@/lib/api';
import { money, patientName } from '@/lib/format';

/**
 * POR-001..003: the patient portal. Sign in with a mobile number or email and a
 * one-time code; see your reports, bills and visits; book; choose how the lab
 * may contact you. It never shares the staff session.
 */

const KEY = 'lims.portal';

class PortalError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

function session(): string | null {
  try {
    return sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}

async function call<T>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const t = session();
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/api/v1/portal${path}`, {
      method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
      headers: { ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(t ? { authorization: `Portal ${t}` } : {}) },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  } catch {
    throw new PortalError(0, 'No connection. Check your internet and try again.');
  }
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errs = Array.isArray(body.errors) ? body.errors.join('. ') : null;
    throw new PortalError(res.status, errs ?? body.detail ?? body.message ?? body.title ?? 'Something went wrong', body.code);
  }
  return body as T;
}

interface Me { lab_name: string; currency: string; contact: string; patients: { id: string; mrn: string; given_name: string; family_name: string | null; branch_name: string }[] }
interface Order {
  id: string; order_no: string; patient_id: string; created_at: string; branch_name: string;
  tests: { test_name: string; status: string }[];
  report: { id: string; status: string; n: number; issued_at: string } | null;
  invoice: { currency: string; total_minor: number; balance_minor: number } | null;
}
interface Invoice {
  id: string; invoice_no: string; order_no: string; currency: string; total_minor: number; paid_minor: number; balance_minor: number; created_at: string; patient_id: string;
  lines: { description: string; amount_minor: number }[] | null;
  payments: { receipt_no: string; method: string; amount_minor: number; received_at: string }[] | null;
}
interface Booking { id: string; starts_at: string; tests: string[]; status: string; status_reason: string | null; patient_id: string; branch_name: string }

export default function PortalPage() {
  return <Suspense fallback={<div className="boot">Loading…</div>}><Portal /></Suspense>;
}

function Portal() {
  const params = useSearchParams();
  const [lab, setLab] = useState(params.get('lab') ?? '');
  const [me, setMe] = useState<Me | null>(null);
  const [checked, setChecked] = useState(false);

  const load = useCallback(async () => {
    if (!session()) return setChecked(true);
    try {
      setMe(await call<Me>('/me'));
    } catch {
      try {
        sessionStorage.removeItem(KEY);
      } catch {
        /* ignore */
      }
    }
    setChecked(true);
  }, []);
  useEffect(() => void load(), [load]);

  if (!checked) return <div className="boot">Loading…</div>;
  if (!me) return <SignIn lab={lab} setLab={setLab} onDone={load} />;
  return <Home me={me} onSignOut={async () => {
    await call('/sessions/end', { method: 'POST' }).catch(() => undefined);
    try {
      sessionStorage.removeItem(KEY);
    } catch {
      /* ignore */
    }
    setMe(null);
  }} />;
}

function SignIn({ lab, setLab, onDone }: { lab: string; setLab: (s: string) => void; onDone: () => void }) {
  const [contact, setContact] = useState('');
  const [code, setCode] = useState('');
  const [step, setStep] = useState<'contact' | 'code'>('contact');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const askCode = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await call('/codes', { body: { lab: lab.trim(), contact: contact.trim() } });
      setStep('code');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const signIn = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const s = await call<{ token: string }>('/sessions', { body: { lab: lab.trim(), contact: contact.trim(), code: code.trim() } });
      sessionStorage.setItem(KEY, s.token);
      onDone();
    } catch (err) {
      setError((err as Error).message);
      setCode('');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="portal">
      <form className="card portal-login" onSubmit={step === 'contact' ? askCode : signIn}>
        <h1>Your lab results</h1>
        {step === 'contact' ? (
          <>
            <p className="muted">Enter the mobile number or email you gave the lab. We will send you a sign-in code.</p>
            {!new URLSearchParams(typeof location !== 'undefined' ? location.search : '').get('lab') && (
              <label className="field">Lab<input value={lab} onChange={(e) => setLab(e.target.value)} required autoCapitalize="none" /></label>
            )}
            <label className="field">Mobile number or email<input value={contact} onChange={(e) => setContact(e.target.value)} required autoComplete="tel" inputMode="email" /></label>
          </>
        ) : (
          <>
            <p className="muted">If {contact} is registered with the lab, a 6-digit code is on its way. It expires in 10 minutes.</p>
            <label className="field">Code<input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} required autoFocus inputMode="numeric" autoComplete="one-time-code" /></label>
          </>
        )}
        {error && <div className="alert error" role="alert">{error}</div>}
        <button className="primary block" disabled={busy}>{step === 'contact' ? 'Send code' : 'Sign in'}</button>
        {step === 'code' && <button type="button" className="ghost small" onClick={() => { setStep('contact'); setError(null); }}>Use another number</button>}
        <p className="small muted">The lab will never ask you for this code.</p>
      </form>
    </div>
  );
}

function Home({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  const [tab, setTab] = useState<'results' | 'bills' | 'visits' | 'settings'>('results');
  const nameOf = (id: string) => {
    const p = me.patients.find((x) => x.id === id);
    return p ? patientName(p) : '';
  };
  return (
    <div className="portal">
      <header className="portal-head">
        <div><strong>{me.lab_name}</strong><span>Signed in as {me.contact}</span></div>
        <button className="ghost small" onClick={onSignOut}>Sign out</button>
      </header>
      <div className="tabs" role="tablist">
        {(['results', 'bills', 'visits', 'settings'] as const).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
            {{ results: 'Results', bills: 'Bills', visits: 'Visits', settings: 'Messages' }[t]}
          </button>
        ))}
      </div>
      {tab === 'results' && <Results nameOf={nameOf} many={me.patients.length > 1} />}
      {tab === 'bills' && <Bills nameOf={nameOf} />}
      {tab === 'visits' && <Visits me={me} nameOf={nameOf} />}
      {tab === 'settings' && <Settings me={me} />}
    </div>
  );
}

function useData<T>(path: string, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => call<T>(path).then(setData).catch((e) => setError((e as Error).message)), [path]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => void reload(), deps);
  return { data, error, reload };
}

const Box = ({ children }: { children: ReactNode }) => <div className="card portal-item">{children}</div>;

function Results({ nameOf, many }: { nameOf: (id: string) => string; many: boolean }) {
  const orders = useData<{ items: Order[] }>('/orders');
  const [error, setError] = useState<string | null>(null);
  const open = async (o: Order) => {
    const win = window.open('', '_blank');
    try {
      const l = await call<{ url: string }>(`/reports/${o.report!.id}/link`, { method: 'POST' });
      if (win) win.location.href = l.url;
      else window.location.href = l.url;
    } catch (e) {
      win?.close();
      setError((e as Error).message);
    }
  };
  if (orders.error) return <div className="alert error">{orders.error}</div>;
  if (!orders.data) return <p className="muted">Loading…</p>;
  if (!orders.data.items.length) return <p className="muted">No tests yet.</p>;
  return (
    <>
      {error && <div className="alert error">{error}</div>}
      {orders.data.items.map((o) => (
        <Box key={o.id}>
          <div className="portal-row">
            <div>
              <b>{new Date(o.created_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}</b>
              <span className="muted small"> · {o.order_no}{many ? ` · ${nameOf(o.patient_id)}` : ''}</span>
            </div>
            {o.report && ['final', 'corrected', 'preliminary'].includes(o.report.status) && (
              <button className="primary small" onClick={() => open(o)}>{o.report.status === 'preliminary' ? 'Partial report' : 'Download report'}</button>
            )}
          </div>
          <ul className="portal-tests">
            {o.tests.map((t, i) => <li key={i}><span>{t.test_name}</span><em className={`badge ${t.status === 'Ready' ? 'ok' : t.status === 'Cancelled' ? '' : 'info'}`}>{t.status}</em></li>)}
          </ul>
          {o.report?.status === 'corrected' && <p className="small warn-text">This report was corrected. The download is the latest version.</p>}
        </Box>
      ))}
    </>
  );
}

function Bills({ nameOf }: { nameOf: (id: string) => string }) {
  const inv = useData<{ items: Invoice[] }>('/invoices');
  if (inv.error) return <div className="alert error">{inv.error}</div>;
  if (!inv.data) return <p className="muted">Loading…</p>;
  if (!inv.data.items.length) return <p className="muted">No bills yet.</p>;
  const methods: Record<string, string> = { cash: 'Cash', card: 'Card', bank_transfer: 'Bank transfer', wallet: 'Mobile wallet' };
  return (
    <>
      {inv.data.items.map((i) => (
        <Box key={i.id}>
          <div className="portal-row">
            <div><b>{i.invoice_no}</b><span className="muted small"> · {nameOf(i.patient_id)}</span></div>
            <em className={`badge ${i.balance_minor > 0 ? 'warn' : 'ok'}`}>{i.balance_minor > 0 ? `Due ${money(i.balance_minor, i.currency)}` : 'Paid'}</em>
          </div>
          <table className="data compact">
            <tbody>
              {(i.lines ?? []).map((l, k) => <tr key={k}><td>{l.description}</td><td className="num">{money(l.amount_minor, i.currency)}</td></tr>)}
              <tr><td><b>Total</b></td><td className="num"><b>{money(i.total_minor, i.currency)}</b></td></tr>
              {(i.payments ?? []).map((p) => (
                <tr key={p.receipt_no}><td className="small">Paid {new Date(p.received_at).toLocaleDateString()} · {methods[p.method] ?? p.method} · {p.receipt_no}</td><td className="num">−{money(p.amount_minor, i.currency)}</td></tr>
              ))}
            </tbody>
          </table>
        </Box>
      ))}
    </>
  );
}

function Visits({ me, nameOf }: { me: Me; nameOf: (id: string) => string }) {
  const list = useData<{ items: Booking[] }>('/bookings');
  const [booking, setBooking] = useState(false);
  const label: Record<string, string> = { requested: 'Requested', booked: 'Booked', checked_in: 'At the lab', completed: 'Done', cancelled: 'Cancelled', no_show: 'Missed', arrived: 'Collector arrived', failed: 'Not collected' };
  return (
    <>
      <button className="primary block" onClick={() => setBooking(true)}>Book a visit</button>
      {list.error && <div className="alert error">{list.error}</div>}
      {list.data && !list.data.items.length && <p className="muted">No upcoming visits.</p>}
      {list.data?.items.map((b) => (
        <Box key={b.id}>
          <div className="portal-row">
            <div>
              <b>{new Date(b.starts_at).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</b>
              <div className="small muted">{nameOf(b.patient_id)} · {b.branch_name} · {b.tests.join(', ')}</div>
            </div>
            <em className={`badge ${b.status === 'booked' ? 'ok' : b.status === 'cancelled' ? 'warn' : 'info'}`}>{label[b.status] ?? b.status}</em>
          </div>
          {b.status === 'requested' && <p className="small muted">The branch confirms your request shortly.</p>}
          {b.status_reason && <p className="small warn-text">{b.status_reason}</p>}
        </Box>
      ))}
      {booking && <BookForm me={me} onClose={() => setBooking(false)} onDone={() => { setBooking(false); list.reload(); }} />}
    </>
  );
}

function BookForm({ me, onClose, onDone }: { me: Me; onClose: () => void; onDone: () => void }) {
  const tomorrow = new Date(Date.now() + 86_400_000);
  const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const [patientId, setPatientId] = useState(me.patients[0]?.id ?? '');
  const [date, setDate] = useState(iso(tomorrow));
  const [slot, setSlot] = useState('');
  const [chosen, setChosen] = useState<string[]>([]);
  const [filter, setFilter] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const tests = useData<{ items: { code: string; name: string; kind: string; instructions: string | null }[] }>('/tests');
  const slots = useData<{ slots: { starts_at: string; free: number }[]; branch_name: string }>(`/availability?patient_id=${patientId}&date=${date}`, [patientId, date]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await call('/bookings', { body: { patient_id: patientId, starts_at: slot, tests: chosen } });
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const prep = (tests.data?.items ?? []).filter((t) => chosen.includes(t.code) && t.instructions).map((t) => t.instructions);
  const shown = (tests.data?.items ?? []).filter((t) => !filter || t.name.toLowerCase().includes(filter.toLowerCase()));
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label="Book a visit">
      <form className="dialog" onSubmit={submit}>
        <header><h2>Book a visit{slots.data ? ` · ${slots.data.branch_name}` : ''}</h2></header>
        <div className="body portal-book">
          {me.patients.length > 1 && (
            <label className="field">For<select value={patientId} onChange={(e) => { setPatientId(e.target.value); setSlot(''); }}>{me.patients.map((p) => <option key={p.id} value={p.id}>{patientName(p)}</option>)}</select></label>
          )}
          <label className="field">Day<input type="date" min={iso(new Date())} value={date} onChange={(e) => { setDate(e.target.value); setSlot(''); }} /></label>
          <div className="slots">
            {slots.data?.slots.filter((s) => Date.parse(s.starts_at) > Date.now() + 30 * 60_000).map((s) => (
              <button type="button" key={s.starts_at} disabled={!s.free} className={slot === s.starts_at ? 'primary' : ''} onClick={() => setSlot(s.starts_at)}>
                {new Date(s.starts_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </button>
            ))}
            {slots.data && !slots.data.slots.length && <p className="muted">No times on this day.</p>}
            {slots.error && <p className="warn-text">{slots.error}</p>}
          </div>
          <label className="field">Tests<input placeholder="Search tests" value={filter} onChange={(e) => setFilter(e.target.value)} /></label>
          <div className="portal-tests-pick">
            {shown.map((t) => (
              <label key={t.code} className="check">
                <input type="checkbox" checked={chosen.includes(t.code)} onChange={(e) => setChosen(e.target.checked ? [...chosen, t.code] : chosen.filter((c) => c !== t.code))} />
                {t.name}{t.kind === 'panel' && <span className="muted small"> (panel)</span>}
              </label>
            ))}
          </div>
          {prep.length > 0 && <div className="alert info">Before your visit: {prep.join(' ')}</div>}
          {error && <div className="alert error" role="alert">{error}</div>}
        </div>
        <footer>
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy || !slot || !chosen.length}>Request booking</button>
        </footer>
      </form>
    </div>
  );
}

function Settings({ me }: { me: Me }) {
  const prefs = useData<{ items: { patient_id: string; language: string; opt_out: string[] }[] }>('/preferences');
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const save = async (p: { patient_id: string; language: string; opt_out: string[] }) => {
    setSaved(null);
    setError(null);
    try {
      await call(`/preferences/${p.patient_id}`, { method: 'PUT', body: { language: p.language, opt_out: p.opt_out } });
      setSaved(p.patient_id);
      prefs.reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const channels: [string, string][] = [['sms', 'SMS'], ['whatsapp', 'WhatsApp'], ['email', 'Email']];
  return (
    <>
      <p className="muted">Choose how the lab may send you messages about reports and appointments.</p>
      {error && <div className="alert error">{error}</div>}
      {prefs.data?.items.map((p) => {
        const person = me.patients.find((x) => x.id === p.patient_id);
        return (
          <Box key={p.patient_id}>
            <b>{person ? patientName(person) : ''}</b>
            <div className="portal-prefs">
              {channels.map(([k, name]) => (
                <label key={k} className="check">
                  <input type="checkbox" checked={!p.opt_out.includes(k)}
                    onChange={(e) => save({ ...p, opt_out: e.target.checked ? p.opt_out.filter((c) => c !== k) : [...p.opt_out, k] })} />
                  {name}
                </label>
              ))}
              <label className="field">Language
                <select value={p.language} onChange={(e) => save({ ...p, language: e.target.value })}>
                  <option value="en">English</option>
                  <option value="ur">اردو (Urdu)</option>
                </select>
              </label>
            </div>
            {saved === p.patient_id && <p className="small ok-text">Saved.</p>}
          </Box>
        );
      })}
    </>
  );
}
