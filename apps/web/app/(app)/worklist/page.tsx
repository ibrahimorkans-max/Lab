'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Alert, Empty, Flag, Loading, Priority, useLoad } from '@/components/ui';
import { api } from '@/lib/api';
import { PatientSnapshot, patientName, shortTime } from '@/lib/format';

interface WorkItem {
  order_item_id: string;
  order_id: string;
  order_no: string;
  test_code: string;
  test_name: string;
  department: string;
  priority: string;
  patient_snapshot: PatientSnapshot;
  accession_no: string;
  received_at: string;
  due_at: string | null;
  overdue: boolean;
  results: { code: string; status: string; flag: string | null; critical: boolean }[];
}

/** UI-008: received specimens waiting for results, STAT first, then by arrival. Refreshes itself. */
export default function WorklistPage() {
  const router = useRouter();
  const catalog = useLoad(() => api<{ departments: { code: string; name: string }[] }>('/catalog'), []);
  const [dept, setDept] = useState('');
  const list = useLoad(() => api<{ items: WorkItem[] }>(`/worklist${dept ? `?department=${dept}` : ''}`), [dept]);

  const { reload } = list;
  useEffect(() => {
    const t = setInterval(() => reload(), 5000);
    return () => clearInterval(t);
  }, [reload]);

  const progress = (w: WorkItem) => {
    if (!w.results.length) return <span className="badge">Waiting</span>;
    if (w.results.every((r) => r.status === 'verified')) return <span className="badge primary">Awaiting sign-off</span>;
    if (w.results.some((r) => r.status === 'entered')) return <span className="badge info">Entered</span>;
    return <span className="badge">In progress</span>;
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Worklist</h1>
          <p>Specimens received in the lab whose results are not yet authorized.</p>
        </div>
        <label className="field">
          Department
          <select value={dept} onChange={(e) => setDept(e.target.value)}>
            <option value="">All departments</option>
            {catalog.data?.departments.map((d) => <option key={d.code} value={d.code}>{d.name}</option>)}
          </select>
        </label>
      </div>
      <Alert>{list.error}</Alert>
      <div className="card flush">
        {!list.data ? (
          <Loading />
        ) : list.data.items.length === 0 ? (
          <Empty>Nothing waiting. New specimens appear here once reception scans them.</Empty>
        ) : (
          <table className="data">
            <thead>
              <tr><th>Priority</th><th>Due</th><th>Order</th><th>Patient</th><th>Test</th><th>Tube</th><th>Progress</th><th>Flags</th></tr>
            </thead>
            <tbody>
              {list.data.items.map((w) => (
                <tr key={w.order_item_id + w.accession_no} className="clickable" onClick={() => router.push(`/results/?order=${w.order_id}&item=${w.order_item_id}`)}>
                  <td><Priority value={w.priority} /></td>
                  <td className={w.overdue ? 'prio-stat nowrap' : 'nowrap'}>{shortTime(w.due_at)}{w.overdue && ' · overdue'}</td>
                  <td className="mono">{w.order_no}</td>
                  <td>{patientName(w.patient_snapshot)}</td>
                  <td><strong className="mono">{w.test_code}</strong> {w.test_name}</td>
                  <td className="mono small">{w.accession_no}</td>
                  <td>{progress(w)}</td>
                  <td>{w.results.filter((r) => r.flag && r.flag !== 'N').map((r) => <span key={r.code} className="nowrap" style={{ marginRight: 6, display: "inline-block" }}>{r.code} <Flag flag={r.flag} /></span>)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
