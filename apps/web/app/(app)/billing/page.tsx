'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Alert, Empty, Loading, useLoad } from '@/components/ui';
import { api } from '@/lib/api';
import { money, PatientSnapshot, patientName, shortTime } from '@/lib/format';
import { useSession } from '@/lib/session';

interface Daily {
  date: string;
  provisional: boolean;
  invoices: number;
  gross_minor: number;
  discounts_minor: number;
  tax_minor: number;
  net_minor: number;
  collected_minor: number;
  by_method: { method: string; count: number; amount_minor: number }[];
  refunds: { count: number; amount_minor: number };
  credit_notes: { count: number; amount_minor: number };
  net_collected_minor: number;
  payments_issued_offline: number;
}
interface Outstanding {
  items: { id: string; invoice_no: string; order_id: string; order_no: string; patient_snapshot: PatientSnapshot; balance_minor: number; age_days: number; bucket: string; created_at: string; currency: string }[];
  buckets: Record<string, number>;
  total_minor: number;
}

const METHODS: Record<string, string> = { cash: 'Cash', card: 'Card', bank_transfer: 'Bank transfer', wallet: 'Mobile wallet' };

/** BIL-012 / BIL-014: the day at this branch, and who still owes what. */
export default function BillingPage() {
  const { me } = useSession();
  const [date, setDate] = useState('');
  // In the cloud the report is per branch: choose one. On a branch server it is that server's branch.
  const branches = useLoad(() => (me.mode === 'cloud' ? api<{ items: { id: string; code: string; name: string }[] }>('/branches') : Promise.resolve({ items: [] })), []);
  const [branchId, setBranchId] = useState('');
  const branch = me.mode === 'cloud' ? branchId || me.branch_id || branches.data?.items[0]?.id || '' : '';
  const daily = useLoad(
    () => (me.mode === 'cloud' && !branch
      ? Promise.resolve(null as unknown as Daily)
      : api<Daily>(`/billing/daily?${new URLSearchParams({ ...(date ? { date } : {}), ...(branch ? { branch_id: branch } : {}) })}`)),
    [date, branch],
  );
  const outstanding = useLoad(() => api<Outstanding>('/billing/outstanding'), []);
  const cur = outstanding.data?.items[0]?.currency ?? 'PKR';
  const d = daily.data;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Billing</h1>
          <p>Collections for the day and open balances.</p>
        </div>
        <div className="btn-row">
        {me.mode === 'cloud' && (
          <label className="field">
            Branch
            <select value={branch} onChange={(e) => setBranchId(e.target.value)}>
              {branches.data?.items.map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}
            </select>
          </label>
        )}
        <label className="field">
          Day
          <input type="date" value={date || d?.date || ''} onChange={(e) => setDate(e.target.value)} max={new Date().toISOString().slice(0, 10)} />
        </label>
        </div>
      </div>
      <Alert>{daily.error}</Alert>
      {d && (
        <>
          {d.provisional && <Alert kind="warn">Provisional: some of this day&apos;s payments have not reached the cloud yet. The figures can still change.</Alert>}
          <div className="grid-3">
            <div className="card stat"><b>{money(d.net_collected_minor, cur)}</b><span>Collected, after {money(d.refunds.amount_minor, cur)} refunds</span></div>
            <div className="card stat"><b>{money(d.net_minor, cur)}</b><span>Billed on {d.invoices} invoices, after {money(d.discounts_minor, cur)} discounts</span></div>
            <div className="card stat"><b>{d.payments_issued_offline}</b><span>Receipts issued while offline</span></div>
          </div>
          <div className="card flush" style={{ marginTop: 14 }}>
            <div className="card-head"><h2>By payment method</h2></div>
            {!d.by_method.length ? <Empty>No payments on this day.</Empty> : (
              <table className="data">
                <thead><tr><th>Method</th><th className="num">Payments</th><th className="num">Amount</th></tr></thead>
                <tbody>
                  {d.by_method.map((m) => <tr key={m.method}><td>{METHODS[m.method] ?? m.method}</td><td className="num">{m.count}</td><td className="num">{money(m.amount_minor, cur)}</td></tr>)}
                  <tr><td>Refunds</td><td className="num">{d.refunds.count}</td><td className="num">−{money(d.refunds.amount_minor, cur)}</td></tr>
                  <tr><td>Credit notes issued</td><td className="num">{d.credit_notes.count}</td><td className="num">{money(d.credit_notes.amount_minor, cur)}</td></tr>
                  <tr><td><strong>Net collected</strong></td><td /><td className="num"><strong>{money(d.net_collected_minor, cur)}</strong></td></tr>
                </tbody>
              </table>
            )}
          </div>
        </>
      )}
      {!d && !daily.error && <Loading />}

      <div className="card flush" style={{ marginTop: 14 }}>
        <div className="card-head">
          <h2>Outstanding</h2>
          {outstanding.data && (
            <span className="small muted">
              {Object.entries(outstanding.data.buckets).map(([b, v]) => `${b} days: ${money(v, cur)}`).join(' · ')}
            </span>
          )}
        </div>
        {!outstanding.data ? <Loading /> : !outstanding.data.items.length ? <Empty>No open balances.</Empty> : (
          <table className="data">
            <thead><tr><th>Invoice</th><th>Order</th><th>Patient</th><th>Since</th><th className="num">Age</th><th className="num">Balance</th></tr></thead>
            <tbody>
              {outstanding.data.items.map((r) => (
                <tr key={r.id}>
                  <td className="mono small">{r.invoice_no}</td>
                  <td className="mono"><Link href={`/orders/view/?id=${r.order_id}`}>{r.order_no}</Link></td>
                  <td>{patientName(r.patient_snapshot)}</td>
                  <td>{shortTime(r.created_at)}</td>
                  <td className="num">{r.age_days} d</td>
                  <td className="num"><strong>{money(r.balance_minor, r.currency)}</strong></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
