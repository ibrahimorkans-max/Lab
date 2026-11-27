'use client';

import { FormEvent, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { money, PatientSnapshot, patientName, time } from '@/lib/format';
import { useSession } from '@/lib/session';
import { Alert, Dialog, SyncBadge, useAction, useLoad } from './ui';

interface Payment {
  id: string;
  receipt_no: string;
  method: string;
  amount_minor: number;
  reference: string | null;
  received_at: string;
  issued_offline: boolean;
  received_by_name: string | null;
  refunded_minor: number;
}
interface Invoice {
  id: string;
  invoice_no: string;
  currency: string;
  subtotal_minor: number;
  discount_minor: number;
  tax_minor: number;
  total_minor: number;
  discount_reason: string | null;
  paid_minor: number;
  refunded_minor: number;
  credited_minor: number;
  balance_minor: number;
  refund_due_minor: number;
  unsynced_changes: number;
  lines: { id: string; description: string; line_total_minor: number }[];
  payments: Payment[];
  credit_notes: { id: string; credit_no: string; amount_minor: number; reason: string }[];
}
interface Receipt {
  receipt_no: string;
  method: string;
  amount_minor: number;
  currency: string;
  reference: string | null;
  received_at: string;
  issued_offline: boolean;
  received_by_name: string | null;
  invoice_no: string;
  order_no: string;
  total_minor: number;
  balance_after_minor: number;
  patient_snapshot: PatientSnapshot;
  lab_name: string;
  branch_name: string;
  branch_phone: string | null;
}

const METHODS: Record<string, string> = { cash: 'Cash', card: 'Card', bank_transfer: 'Bank transfer', wallet: 'Mobile wallet' };

/** UI-013 on the order page: what is owed, what was paid, and taking a payment. */
export function BillingCard({ orderId }: { orderId: string }) {
  const { me, can } = useSession();
  const inv = useLoad(() => api<Invoice>(`/orders/${orderId}/invoice`), [orderId]);
  const [paying, setPaying] = useState(false);
  const [refunding, setRefunding] = useState<Payment | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const node = me.mode === 'node';

  const printReceipt = async (paymentId: string) => {
    setReceipt(await api<Receipt>(`/payments/${paymentId}/receipt`));
    // Clear afterwards so the receipt never rides along with a later label print.
    window.addEventListener('afterprint', () => setReceipt(null), { once: true });
    setTimeout(() => window.print(), 50);
  };

  if (!can('billing:read')) return null;
  if (!inv.data) return inv.error ? <div className="card"><Alert>{inv.error}</Alert></div> : null;
  const i = inv.data;
  const c = i.currency;

  return (
    <div className="card flush" style={{ marginTop: 14 }}>
      <div className="card-head">
        <h2>Billing <span className="mono muted small">{i.invoice_no}</span></h2>
        <span className="actions">
          <SyncBadge unsynced={i.unsynced_changes} />
          {node && can('billing:collect') && i.balance_minor > 0 && <button className="primary small" onClick={() => setPaying(true)}>Take payment</button>}
        </span>
      </div>
      <table className="data">
        <tbody>
          {i.lines.map((l) => (
            <tr key={l.id}><td>{l.description}</td><td className="num">{money(l.line_total_minor, c)}</td></tr>
          ))}
          {i.discount_minor > 0 && (
            <tr><td>Discount{i.discount_reason && <span className="muted small"> · {i.discount_reason}</span>}</td><td className="num">−{money(i.discount_minor, c)}</td></tr>
          )}
          <tr><td><strong>Total</strong></td><td className="num"><strong>{money(i.total_minor, c)}</strong></td></tr>
          {i.credit_notes.map((cn) => (
            <tr key={cn.id}><td>Credit note <span className="mono small">{cn.credit_no}</span><div className="small muted">{cn.reason}</div></td><td className="num">−{money(cn.amount_minor, c)}</td></tr>
          ))}
          {i.payments.map((p) => (
            <tr key={p.id}>
              <td>
                {METHODS[p.method] ?? p.method} <span className="mono small">{p.receipt_no}</span>
                {p.issued_offline && <span className="badge" style={{ marginLeft: 6 }}>Issued offline</span>}
                <div className="small muted">{time(p.received_at)}{p.received_by_name && ` · ${p.received_by_name}`}{p.reference && ` · ${p.reference}`}{p.refunded_minor > 0 && ` · refunded ${money(p.refunded_minor, c)}`}</div>
              </td>
              <td className="num">
                −{money(p.amount_minor, c)}{' '}
                <button className="small ghost" onClick={() => printReceipt(p.id)}>Receipt</button>
                {node && can('billing:refund') && p.amount_minor > p.refunded_minor && <button className="small ghost" onClick={() => setRefunding(p)}>Refund</button>}
              </td>
            </tr>
          ))}
          <tr>
            <td><strong>{i.refund_due_minor > 0 ? 'Refund due to patient' : 'Balance due'}</strong></td>
            <td className="num"><strong style={{ color: i.balance_minor > 0 ? 'var(--warn)' : i.refund_due_minor > 0 ? 'var(--danger)' : 'var(--ok)' }}>
              {money(i.refund_due_minor > 0 ? i.refund_due_minor : i.balance_minor, c)}
            </strong></td>
          </tr>
        </tbody>
      </table>

      {paying && <PayDialog invoice={i} onClose={() => setPaying(false)} onPaid={async (id) => { setPaying(false); await inv.reload(); await printReceipt(id); }} />}
      {refunding && <RefundDialog payment={refunding} currency={c} onClose={() => setRefunding(null)} onDone={async () => { setRefunding(null); await inv.reload(); }} />}

      {receipt && (
        <div className="print-area receipt" aria-hidden="true">
          <div className="receipt-body">
            <strong>{receipt.lab_name}</strong>
            <div>{receipt.branch_name}{receipt.branch_phone && ` · ${receipt.branch_phone}`}</div>
            <hr />
            <div>Receipt <b>{receipt.receipt_no}</b></div>
            <div>{time(receipt.received_at)}</div>
            {receipt.issued_offline && <div><b>Issued offline</b></div>}
            <hr />
            <div>{patientName(receipt.patient_snapshot)} · {receipt.patient_snapshot.mrn}</div>
            <div>Order {receipt.order_no} · Invoice {receipt.invoice_no}</div>
            <hr />
            <div className="row"><span>Invoice total</span><span>{money(receipt.total_minor, receipt.currency)}</span></div>
            <div className="row"><span>Paid ({METHODS[receipt.method] ?? receipt.method})</span><b>{money(receipt.amount_minor, receipt.currency)}</b></div>
            {receipt.reference && <div className="row"><span>Reference</span><span>{receipt.reference}</span></div>}
            <div className="row"><span>Balance</span><span>{money(Math.max(receipt.balance_after_minor, 0), receipt.currency)}</span></div>
            <hr />
            <div>Received by {receipt.received_by_name ?? '—'}</div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * One idempotency key per payment attempt: a double click, or a retry after the
 * network dropped, returns the same payment instead of charging twice (BIL-004).
 */
function PayDialog({ invoice, onClose, onPaid }: { invoice: Invoice; onClose: () => void; onPaid: (paymentId: string) => void }) {
  const [method, setMethod] = useState('cash');
  const [amount, setAmount] = useState((invoice.balance_minor / 100).toFixed(2));
  const [tendered, setTendered] = useState('');
  const [reference, setReference] = useState('');
  const idempotencyKey = useMemo(() => crypto.randomUUID(), []);
  const { busy, error, run } = useAction();
  const minor = Math.round(Number(amount) * 100);
  const change = method === 'cash' && tendered ? Math.round(Number(tendered) * 100) - minor : 0;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const p = await run(() =>
      api<{ id: string }>(`/invoices/${invoice.id}/payments`, {
        body: { method, amount_minor: minor, reference: reference.trim() || undefined },
        headers: { 'Idempotency-Key': idempotencyKey },
      }),
    );
    if (p) onPaid(p.id);
  };
  return (
    <Dialog title={`Take payment · balance ${money(invoice.balance_minor, invoice.currency)}`} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="body">
          <Alert>{error}{error?.includes('cash shift') && <> <a href="/cash/" target="_blank" rel="noreferrer">Open the cash drawer</a></>}</Alert>
          <div className="form-grid">
            <label className="field">
              Method
              <select value={method} onChange={(e) => setMethod(e.target.value)}>
                {Object.entries(METHODS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </label>
            <label className="field">
              Amount ({invoice.currency})
              <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required autoFocus />
            </label>
            {method === 'cash' ? (
              <label className="field">
                Cash received
                <input inputMode="decimal" value={tendered} onChange={(e) => setTendered(e.target.value)} />
                {tendered && <span className="hint">{change >= 0 ? `Change: ${money(change, invoice.currency)}` : 'Less than the amount'}</span>}
              </label>
            ) : (
              <label className="field">
                Reference
                <input value={reference} onChange={(e) => setReference(e.target.value)} placeholder={method === 'card' ? 'Slip number' : 'Transaction ID'} required={method !== 'cash'} />
              </label>
            )}
          </div>
          <p className="small muted">Pay part now and the rest later, or split across methods with several payments.</p>
        </div>
        <footer>
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy || !(minor > 0) || minor > invoice.balance_minor || (method === 'cash' && !!tendered && change < 0)}>
            {busy ? 'Saving…' : `Receive ${money(minor > 0 ? minor : 0, invoice.currency)}`}
          </button>
        </footer>
      </form>
    </Dialog>
  );
}

/** BIL-008: against one payment; the server asks for the password again. */
function RefundDialog({ payment, currency, onClose, onDone }: { payment: Payment; currency: string; onClose: () => void; onDone: () => void }) {
  const left = payment.amount_minor - payment.refunded_minor;
  const [amount, setAmount] = useState((left / 100).toFixed(2));
  const [reason, setReason] = useState('');
  const idempotencyKey = useMemo(() => crypto.randomUUID(), []);
  const { busy, error, run } = useAction();
  const minor = Math.round(Number(amount) * 100);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (await run(() => api(`/payments/${payment.id}/refunds`, { body: { amount_minor: minor, reason: reason.trim() }, headers: { 'Idempotency-Key': idempotencyKey } }))) onDone();
  };
  return (
    <Dialog title={`Refund from ${payment.receipt_no}`} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="body">
          <Alert>{error}{error?.includes('cash shift') && <> <a href="/cash/" target="_blank" rel="noreferrer">Open the cash drawer</a></>}</Alert>
          <div className="form-grid">
            <label className="field">Amount ({currency})<input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required autoFocus /><span className="hint">At most {money(left, currency)}</span></label>
            <label className="field wide">Reason<input value={reason} onChange={(e) => setReason(e.target.value)} required minLength={3} /></label>
          </div>
        </div>
        <footer>
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="danger" disabled={busy || !(minor > 0) || minor > left || reason.trim().length < 3}>Refund {money(minor > 0 ? minor : 0, currency)}</button>
        </footer>
      </form>
    </Dialog>
  );
}
