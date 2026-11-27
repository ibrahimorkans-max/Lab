'use client';

import { ChangeEvent, FormEvent, useState } from 'react';
import { Alert, Dialog, Empty, Loading, useAction, useLoad } from '@/components/ui';
import { api } from '@/lib/api';
import { money, shortTime } from '@/lib/format';
import { useSession } from '@/lib/session';

interface Figures {
  opening_float_minor: number;
  cash_payments_minor: number;
  cash_refunds_minor: number;
  drawer_expenses_minor: number;
  expected_minor: number;
  by_method: { method: string; count: number; amount_minor: number; refunded_minor: number }[];
}
interface Shift {
  id: string;
  shift_no: string;
  cashier_id: string;
  cashier_name: string;
  kind: 'desk' | 'field';
  currency: string;
  opening_float_minor: number;
  opened_at: string;
  status: 'open' | 'closed';
  closed_at: string | null;
  expected_minor: number;
  counted_minor: number | null;
  difference_minor: number | null;
  adjustments: { id: string; amount_minor: number; reason: string; by_name: string; created_at: string }[];
  adjustments_minor: number;
  adjusted_difference_minor: number | null;
  figures: Figures;
  note: string | null;
}
interface Expense {
  id: string;
  expense_no: string;
  category: string;
  description: string | null;
  amount_minor: number;
  currency: string;
  payee: string;
  paid_from: string;
  spent_on: string;
  has_attachment: boolean;
  status: string;
  void_reason: string | null;
  created_by_name: string;
}

const METHODS: Record<string, string> = { cash: 'Cash', card: 'Card', bank_transfer: 'Bank transfer', wallet: 'Mobile wallet' };
const FROM: Record<string, string> = { drawer: 'Cash drawer', bank: 'Bank', card: 'Card', other: 'Other' };
const CATEGORIES = ['Supplies', 'Utilities', 'Transport', 'Maintenance', 'Refreshments', 'Courier', 'Other'];

/** Whole currency units typed by a person, as minor units; null when not a valid amount. */
const toMinor = (s: string): number | null => (/^\d+(\.\d{1,2})?$/.test(s.trim()) ? Math.round(Number(s) * 100) : null);
const signed = (m: number, cur: string) => (m > 0 ? `+${money(m, cur)}` : money(m, cur));

/** BIL-010/011/015: the cashier's drawer, the day's shifts, and expenses. */
export default function CashPage() {
  const { me, can } = useSession();
  const mine = useLoad(() => api<{ shift: Shift | null }>('/shifts/current'), []);
  const shifts = useLoad(() => (can('billing:read') ? api<{ items: Shift[] }>('/shifts') : Promise.resolve({ items: [] })), []);
  const expenses = useLoad(() => (can('billing:read') ? api<{ items: Expense[]; total_minor: number }>('/expenses') : Promise.resolve({ items: [], total_minor: 0 })), []);
  const [float, setFloat] = useState('0');
  const [counted, setCounted] = useState('');
  const [recording, setRecording] = useState(false);
  const [adjusting, setAdjusting] = useState<Shift | null>(null);
  const action = useAction();
  const s = mine.data?.shift;
  const cur = s?.currency ?? 'PKR';
  const reloadAll = () => Promise.all([mine.reload(), shifts.reload(), expenses.reload()]);

  const open = async (e: FormEvent) => {
    e.preventDefault();
    const m = toMinor(float);
    if (m === null) return;
    if (await action.run(() => api('/shifts', { body: { opening_float_minor: m } }))) reloadAll();
  };
  const close = async (e: FormEvent) => {
    e.preventDefault();
    const m = toMinor(counted);
    if (m === null || !s) return;
    const diff = m - s.expected_minor;
    if (diff !== 0 && !window.confirm(`The drawer is ${diff > 0 ? 'over' : 'short'} by ${money(Math.abs(diff), cur)}. Close the shift anyway?`)) return;
    if (await action.run(() => api(`/shifts/${s.id}/close`, { body: { counted_minor: m } }))) {
      setCounted('');
      reloadAll();
    }
  };
  const voidExpense = async (x: Expense) => {
    const reason = window.prompt(`Void ${x.expense_no}? Reason:`);
    if (reason && reason.trim().length >= 3 && (await action.run(() => api(`/expenses/${x.id}/void`, { body: { reason: reason.trim() } })))) reloadAll();
  };
  const openAttachment = async (x: Expense) => {
    const win = window.open('', '_blank');
    const res = await api<Response>(`/expenses/${x.id}/attachment`, { raw: true }).catch(() => null);
    if (!res) return win?.close();
    const url = URL.createObjectURL(await res.blob());
    if (win) win.location.href = url;
  };

  const countedMinor = toMinor(counted);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Cash drawer</h1>
          <p>Open your shift before taking cash. Close it with the amount you count.</p>
        </div>
        {can('billing:collect') && <button onClick={() => setRecording(true)}>Record expense</button>}
      </div>
      <Alert>{action.error ?? mine.error}</Alert>

      {!mine.data ? <Loading /> : !s ? (
        <form className="card" onSubmit={open} style={{ maxWidth: 460 }}>
          <h2>Open my shift</h2>
          <label className="field">
            Opening float (cash in the drawer now)
            <input inputMode="decimal" value={float} onChange={(e) => setFloat(e.target.value)} />
          </label>
          <button className="primary" style={{ marginTop: 10 }} disabled={action.busy || toMinor(float) === null}>Open shift</button>
        </form>
      ) : (
        <div className="grid-2">
          <div className="card">
            <h2>{s.kind === 'field' ? 'Field cash' : 'My shift'} · <span className="mono">{s.shift_no}</span></h2>
            <p className="muted small">Opened {shortTime(s.opened_at)}</p>
            <table className="data compact">
              <tbody>
                <tr><td>Opening float</td><td className="num">{money(s.figures.opening_float_minor, cur)}</td></tr>
                <tr><td>Cash taken</td><td className="num">+{money(s.figures.cash_payments_minor, cur)}</td></tr>
                <tr><td>Cash refunded</td><td className="num">−{money(s.figures.cash_refunds_minor, cur)}</td></tr>
                <tr><td>Expenses paid from the drawer</td><td className="num">−{money(s.figures.drawer_expenses_minor, cur)}</td></tr>
                <tr><td><strong>Should be in the drawer</strong></td><td className="num"><strong>{money(s.expected_minor, cur)}</strong></td></tr>
              </tbody>
            </table>
            <h3 style={{ marginTop: 14 }}>All methods this shift</h3>
            {!s.figures.by_method.length ? <p className="muted small">No payments yet.</p> : (
              <table className="data compact">
                <tbody>
                  {s.figures.by_method.map((m) => (
                    <tr key={m.method}><td>{METHODS[m.method] ?? m.method} · {m.count}</td><td className="num">{money(m.amount_minor, cur)}{m.refunded_minor ? ` (−${money(m.refunded_minor, cur)})` : ''}</td></tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <form className="card" onSubmit={close}>
            <h2>Close my shift</h2>
            <label className="field">
              Cash counted in the drawer
              <input inputMode="decimal" value={counted} onChange={(e) => setCounted(e.target.value)} placeholder="0.00" />
            </label>
            {countedMinor !== null && (
              <p className={countedMinor === s.expected_minor ? '' : 'warn-text'} style={{ marginTop: 8 }}>
                {countedMinor === s.expected_minor ? 'Matches the expected amount.' : `${countedMinor > s.expected_minor ? 'Over' : 'Short'} by ${money(Math.abs(countedMinor - s.expected_minor), cur)}.`}
              </p>
            )}
            <p className="small muted">After closing, the shift is locked. A supervisor corrects it with an adjustment.</p>
            <button className="primary" disabled={action.busy || countedMinor === null}>Close shift</button>
          </form>
        </div>
      )}

      {can('billing:read') && (
        <div className="card flush" style={{ marginTop: 14 }}>
          <div className="card-head"><h2>Shifts</h2></div>
          {!shifts.data ? <Loading /> : !shifts.data.items.length ? <Empty>No shifts yet.</Empty> : (
            <table className="data">
              <thead><tr><th>Shift</th><th>Cashier</th><th>Opened</th><th>Status</th><th className="num">Expected</th><th className="num">Counted</th><th className="num">Difference</th><th /></tr></thead>
              <tbody>
                {shifts.data.items.map((x) => (
                  <tr key={x.id}>
                    <td className="mono">{x.shift_no}{x.kind === 'field' && <span className="badge" style={{ marginLeft: 6 }}>field</span>}</td>
                    <td>{x.cashier_name}</td>
                    <td className="nowrap">{shortTime(x.opened_at)}</td>
                    <td><span className={`badge ${x.status === 'open' ? 'info' : ''}`}>{x.status}</span></td>
                    <td className="num">{money(x.expected_minor, x.currency)}</td>
                    <td className="num">{x.counted_minor === null ? '—' : money(x.counted_minor, x.currency)}</td>
                    <td className="num">
                      {x.difference_minor === null ? '—' : <span className={x.difference_minor ? 'warn-text' : ''}>{signed(x.difference_minor, x.currency)}</span>}
                      {x.adjustments.length > 0 && <div className="small muted">after adjustments {signed(x.adjusted_difference_minor ?? 0, x.currency)}</div>}
                    </td>
                    <td className="right">{x.status === 'closed' && can('billing:adjust_shift') && <button className="small" onClick={() => setAdjusting(x)}>Adjust…</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {can('billing:read') && (
        <div className="card flush" style={{ marginTop: 14 }}>
          <div className="card-head"><h2>Expenses this month</h2>{expenses.data && <span className="muted">{money(expenses.data.total_minor, me.mode === 'node' ? cur : 'PKR')}</span>}</div>
          {!expenses.data ? <Loading /> : !expenses.data.items.length ? <Empty>No expenses recorded this month.</Empty> : (
            <table className="data">
              <thead><tr><th>Date</th><th>No.</th><th>Category</th><th>Payee</th><th>Paid from</th><th className="num">Amount</th><th /></tr></thead>
              <tbody>
                {expenses.data.items.map((x) => (
                  <tr key={x.id} className={x.status === 'void' ? 'muted' : ''}>
                    <td className="nowrap">{x.spent_on}</td>
                    <td className="mono small">{x.expense_no}</td>
                    <td>{x.category}{x.description && <div className="small muted">{x.description}</div>}</td>
                    <td>{x.payee}</td>
                    <td>{FROM[x.paid_from] ?? x.paid_from}</td>
                    <td className="num">{x.status === 'void' ? <s>{money(x.amount_minor, x.currency)}</s> : money(x.amount_minor, x.currency)}{x.status === 'void' && <div className="small">void: {x.void_reason}</div>}</td>
                    <td className="right nowrap">
                      {x.has_attachment && <button className="small ghost" onClick={() => openAttachment(x)}>Receipt</button>}
                      {x.status === 'recorded' && can('billing:adjust_shift') && me.mode === 'node' && <button className="small ghost" onClick={() => voidExpense(x)}>Void</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {recording && <ExpenseDialog hasShift={!!s} onClose={() => setRecording(false)} onDone={() => { setRecording(false); reloadAll(); }} />}
      {adjusting && <AdjustDialog shift={adjusting} onClose={() => setAdjusting(null)} onDone={() => { setAdjusting(null); reloadAll(); }} />}
    </>
  );
}

function ExpenseDialog({ hasShift, onClose, onDone }: { hasShift: boolean; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ category: 'Supplies', description: '', amount: '', payee: '', paid_from: hasShift ? 'drawer' : 'bank', spent_on: '' });
  const [file, setFile] = useState<{ name: string; type: string; base64: string } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  const pick = (e: ChangeEvent<HTMLInputElement>) => {
    const fl = e.target.files?.[0];
    setFileError(null);
    if (!fl) return setFile(null);
    if (fl.size > 1024 * 1024) return setFileError('The file must be at most 1 MB');
    const r = new FileReader();
    r.onload = () => setFile({ name: fl.name, type: fl.type, base64: String(r.result).split(',')[1] });
    r.readAsDataURL(fl);
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const amount = toMinor(f.amount);
    if (amount === null) return;
    const body = { category: f.category, description: f.description || undefined, amount_minor: amount, payee: f.payee, paid_from: f.paid_from, spent_on: f.spent_on || undefined, attachment: file ?? undefined };
    if (await run(() => api('/expenses', { body }))) onDone();
  };
  return (
    <Dialog title="Record expense" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="body">
          <Alert>{error ?? fileError}</Alert>
          <div className="form-grid">
            <label className="field">Category<select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>{CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select></label>
            <label className="field">Amount<input inputMode="decimal" required value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></label>
            <label className="field">Paid to<input required value={f.payee} onChange={(e) => setF({ ...f, payee: e.target.value })} /></label>
            <label className="field">
              Paid from
              <select value={f.paid_from} onChange={(e) => setF({ ...f, paid_from: e.target.value })}>
                {Object.entries(FROM).map(([k, v]) => <option key={k} value={k} disabled={k === 'drawer' && !hasShift}>{v}{k === 'drawer' && !hasShift ? ' (open your shift first)' : ''}</option>)}
              </select>
            </label>
            <label className="field">Date<input type="date" value={f.spent_on} onChange={(e) => setF({ ...f, spent_on: e.target.value })} /><span className="hint">Today if empty</span></label>
            <label className="field">Receipt (PDF or photo)<input type="file" accept="application/pdf,image/jpeg,image/png,image/webp" onChange={pick} /></label>
            <label className="field wide">Note<input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
          </div>
        </div>
        <footer><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy || toMinor(f.amount) === null}>Save</button></footer>
      </form>
    </Dialog>
  );
}

function AdjustDialog({ shift, onClose, onDone }: { shift: Shift; onClose: () => void; onDone: () => void }) {
  const [amount, setAmount] = useState('');
  const [direction, setDirection] = useState<'-1' | '1'>('-1');
  const [reason, setReason] = useState('');
  const { busy, error, run } = useAction();
  const m = toMinor(amount);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (m === null || m === 0) return;
    if (await run(() => api(`/shifts/${shift.id}/adjustments`, { body: { amount_minor: m * Number(direction), reason } }))) onDone();
  };
  return (
    <Dialog title={`Adjust ${shift.shift_no}`} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="body">
          <Alert>{error}</Alert>
          <p className="muted">Counted {money(shift.counted_minor ?? 0, shift.currency)}, expected {money(shift.expected_minor, shift.currency)}. An adjustment records a correction; the closed figures do not change.</p>
          {shift.adjustments.map((a) => <p key={a.id} className="small">{signed(a.amount_minor, shift.currency)} · {a.reason} · {a.by_name}, {shortTime(a.created_at)}</p>)}
          <div className="form-grid">
            <label className="field">
              Correction
              <select value={direction} onChange={(e) => setDirection(e.target.value as '-1' | '1')}>
                <option value="-1">Reduces what was expected</option>
                <option value="1">Adds to what was expected</option>
              </select>
            </label>
            <label className="field">Amount<input inputMode="decimal" required value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
            <label className="field wide">Reason<input required minLength={3} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
          </div>
          <p className="small muted">Saving asks for your password.</p>
        </div>
        <footer><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !m}>Save adjustment</button></footer>
      </form>
    </Dialog>
  );
}
