'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Alert, Empty, Loading, Priority, Status, SyncBadge, useLoad } from '@/components/ui';
import { api } from '@/lib/api';
import { ageFrom, patientName, sexLabel, time } from '@/lib/format';
import { useSession } from '@/lib/session';

interface Patient {
  id: string;
  mrn: string;
  given_name: string;
  family_name: string | null;
  sex: string;
  birth_date: string | null;
  birth_date_estimated: boolean;
  phone: string | null;
  email: string | null;
  identifiers: { type: string; value: string }[];
  consents: { type: string; granted: boolean; captured_at: string }[];
  created_at: string;
  unsynced_changes: number;
  orders: { id: string; order_no: string; priority: string; status: string; created_at: string; report_status: string | null; tests: number }[];
}

/** UI-004 */
export default function PatientView() {
  const id = useSearchParams().get('id') ?? '';
  const { me, can } = useSession();
  const { data: p, error, loading } = useLoad(() => api<Patient>(`/patients/${id}`), [id]);
  if (loading && !p) return <Loading />;
  if (!p) return <Alert>{error ?? 'Patient not found'}</Alert>;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>{patientName(p)}</h1>
          <p>
            <span className="mono">{p.mrn}</span> · {sexLabel(p.sex)} · {ageFrom(p.birth_date)} <SyncBadge unsynced={p.unsynced_changes} />
          </p>
        </div>
        {can('order:create') && me.mode === 'node' && (
          <Link className="btn primary" href={`/orders/new/?patient=${p.id}`}>New order</Link>
        )}
      </div>
      <div className="grid-2">
        <div className="card">
          <h2>Details</h2>
          <dl className="kv">
            <dt>Date of birth</dt><dd>{p.birth_date ?? '—'}{p.birth_date_estimated && ' (estimated)'}</dd>
            <dt>Phone</dt><dd>{p.phone ?? '—'}</dd>
            <dt>Email</dt><dd>{p.email ?? '—'}</dd>
            {p.identifiers.map((i) => (
              <span key={i.type + i.value} style={{ display: 'contents' }}><dt>{i.type}</dt><dd className="mono">{i.value}</dd></span>
            ))}
            <dt>Registered</dt><dd>{time(p.created_at)}</dd>
            <dt>Consent</dt>
            <dd>{p.consents.length ? p.consents.map((c) => `${c.type.replace(/_/g, ' ')}: ${c.granted ? 'given' : 'refused'}`).join('; ') : 'Not recorded'}</dd>
          </dl>
        </div>
        <div className="card flush">
          <div className="card-head"><h2>Visits</h2></div>
          {p.orders.length === 0 ? (
            <Empty>No orders yet.</Empty>
          ) : (
            <table className="data">
              <thead><tr><th>Order</th><th>Date</th><th>Priority</th><th className="num">Tests</th><th>Report</th></tr></thead>
              <tbody>
                {p.orders.map((o) => (
                  <tr key={o.id}>
                    <td className="mono"><Link href={`/orders/view/?id=${o.id}`}>{o.order_no}</Link></td>
                    <td>{time(o.created_at)}</td>
                    <td><Priority value={o.priority} /></td>
                    <td className="num">{o.tests}</td>
                    <td>{o.status === 'cancelled' ? <Status value="cancelled" /> : o.report_status ? <Status value={o.report_status} /> : <span className="muted">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </>
  );
}
