'use client';

import Link from 'next/link';
import { FormEvent, useRef, useState } from 'react';
import { Alert, Status, useAction } from '@/components/ui';
import { api } from '@/lib/api';
import { ageFrom, PatientSnapshot, patientName, sexLabel } from '@/lib/format';

interface Specimen {
  id: string;
  order_id: string;
  order_no: string;
  accession_no: string;
  container: string;
  specimen_type: string;
  status: string;
  priority: string;
  patient_snapshot: PatientSnapshot;
  tests: { test_code: string; test_name: string; cancelled: boolean }[];
}

/** UI-006: scan the labelled tube, check the patient, confirm collection. */
export default function CollectPage() {
  const [scan, setScan] = useState('');
  const [specimen, setSpecimen] = useState<Specimen | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const lookup = useAction();
  const collect = useAction();

  const find = async (e: FormEvent) => {
    e.preventDefault();
    setDone(null);
    const s = await lookup.run(() => api<Specimen>(`/specimens/by-accession/${encodeURIComponent(scan.trim())}`));
    setSpecimen(s ?? null);
  };
  const confirm = async () => {
    if (!specimen) return;
    const ok = await collect.run(() => api(`/specimens/${specimen.id}/collect`, { body: { accession: specimen.accession_no } }));
    if (ok !== undefined) {
      setDone(`${specimen.accession_no} collected for ${patientName(specimen.patient_snapshot)}.`);
      setSpecimen(null);
      setScan('');
      input.current?.focus();
    }
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Collection</h1>
          <p>Scan the barcode on the labelled tube. Check the patient before confirming.</p>
        </div>
      </div>
      <div className="card" style={{ maxWidth: 640 }}>
        <form onSubmit={find} className="actions">
          <label className="sr-only" htmlFor="scan">Barcode</label>
          <input id="scan" ref={input} className="scan" placeholder="Scan barcode" value={scan} onChange={(e) => setScan(e.target.value)} autoFocus style={{ flex: 1 }} />
          <button disabled={!scan.trim() || lookup.busy}>Find</button>
        </form>
        <div style={{ marginTop: 12 }}>
          <Alert kind="ok">{done}</Alert>
          <Alert>{lookup.error ?? collect.error}</Alert>
        </div>
        {specimen && (
          <div style={{ marginTop: 8 }}>
            <dl className="kv">
              <dt>Patient</dt><dd><strong>{patientName(specimen.patient_snapshot)}</strong> · {sexLabel(specimen.patient_snapshot.sex)} · {ageFrom(specimen.patient_snapshot.birth_date)}</dd>
              <dt>MRN</dt><dd className="mono">{specimen.patient_snapshot.mrn}</dd>
              <dt>Order</dt><dd><Link href={`/orders/view/?id=${specimen.order_id}`} className="mono">{specimen.order_no}</Link></dd>
              <dt>Tube</dt><dd>{specimen.container} · {specimen.specimen_type}</dd>
              <dt>Tests</dt><dd>{specimen.tests.filter((t) => !t.cancelled).map((t) => t.test_name).join(', ')}</dd>
              <dt>Status</dt><dd><Status value={specimen.status} /></dd>
            </dl>
            <div className="actions" style={{ marginTop: 12 }}>
              {specimen.status === 'to_collect' ? (
                <button className="primary" onClick={confirm} disabled={collect.busy}>Confirm collected</button>
              ) : (
                <Alert kind="warn">This specimen is already {specimen.status.replace(/_/g, ' ')}.</Alert>
              )}
              <button className="ghost" onClick={() => { setSpecimen(null); setScan(''); input.current?.focus(); }}>Clear</button>
            </div>
          </div>
        )}
      </div>
    </>
  );
}
