'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { FormEvent, useState } from 'react';
import { Barcode } from '@/components/Barcode';
import { BillingCard } from '@/components/BillingCard';
import { Alert, Dialog, Flag, Loading, Priority, Status, SyncBadge, useAction, useLoad } from '@/components/ui';
import { api, openPdf } from '@/lib/api';
import { ageFrom, PatientSnapshot, patientName, sexLabel, shortTime, time } from '@/lib/format';
import { useSession } from '@/lib/session';

interface OrderView {
  id: string;
  order_no: string;
  patient_id: string;
  patient_snapshot: PatientSnapshot;
  priority: string;
  referring_doctor: string | null;
  clinical: { pregnant?: boolean; fasting_hours?: number; notes?: string };
  status: string;
  currency: string;
  total_minor: number;
  created_at: string;
  unsynced_changes: number;
  items: {
    id: string;
    test_code: string;
    test_name: string;
    department: string;
    status: string;
    cancelled: boolean;
    cancel_reason: string | null;
    due_at: string | null;
    unit_price_minor: number;
    results: { parameter_code: string; flag: string | null; critical: boolean; status: string }[];
  }[];
  specimens: {
    id: string;
    accession_no: string;
    specimen_type: string;
    container: string;
    status: string;
    collected_at: string | null;
    received_at: string | null;
    rejected_reason: string | null;
    item_ids: string[];
  }[];
  report: { id: string; status: string; current_n: number } | null;
}

interface ReportInfo {
  versions: { id: string; n: number; status: string; issued_at: string; change_note: string | null; issued_offline: boolean; pdf_size: number; has_plain_copy?: boolean }[];
}

const REJECT_REASONS = ['hemolyzed', 'clotted', 'insufficient', 'unlabeled', 'mislabeled', 'wrong_container', 'leaked', 'other'];

export default function OrderPage() {
  const params = useSearchParams();
  const id = params.get('id') ?? '';
  const notice = params.get('notice');
  const { me, can } = useSession();
  const { data: o, error, loading, reload } = useLoad(() => api<OrderView>(`/orders/${id}`), [id]);
  const report = useLoad(() => api<ReportInfo>(`/orders/${id}/report`).catch(() => ({ versions: [] }) as ReportInfo), [id]);
  const action = useAction();
  const [collecting, setCollecting] = useState<OrderView['specimens'][number] | null>(null);
  const [rejecting, setRejecting] = useState<OrderView['specimens'][number] | null>(null);
  const [printing, setPrinting] = useState<OrderView['specimens']>([]);
  const [printNotice, setPrintNotice] = useState<string | null>(null);

  if (loading && !o) return <Loading />;
  if (!o) return <Alert>{error ?? 'Order not found'}</Alert>;
  const node = me.mode === 'node';
  const snap = o.patient_snapshot;
  const refresh = async () => {
    await reload();
    await report.reload();
  };

  /** SPC-003: to a label printer on a Device Agent when there is one, else the browser's print dialog. */
  const printLabels = async (specimens: OrderView['specimens']) => {
    const printers = await api<{ items: { id: string; name: string; kind: string }[] }>('/instruments/printers').then((r) => r.items.filter((p) => p.kind === 'label')).catch(() => []);
    if (printers.length) {
      const ok = await action.run(() => api('/specimens/labels/print', { body: { specimen_ids: specimens.map((s) => s.id), printer_id: printers[0].id } }).then(() => true));
      if (ok) setPrintNotice(`Sent ${specimens.length} label${specimens.length === 1 ? '' : 's'} to ${printers[0].name}.`);
      return;
    }
    setPrinting(specimens);
    window.addEventListener('afterprint', () => setPrinting([]), { once: true });
    setTimeout(() => window.print(), 50);
  };
  const issue = () => {
    // Open the tab now, while the click still counts as the user's; the PDF fills it once issued.
    const win = window.open('', '_blank');
    return action.run(async () => {
      try {
        const v = await api<{ id: string }>(`/orders/${o.id}/report`, { body: {} });
        await refresh();
        await openPdf(v.id, win);
      } catch (e) {
        win?.close();
        throw e;
      }
    });
  };
  const cancelItem = (itemId: string, name: string) => {
    const reason = window.prompt(`Reason for cancelling ${name}:`);
    if (reason && reason.trim().length >= 3) action.run(async () => {
      await api(`/orders/${o.id}/items/${itemId}/cancel`, { body: { reason: reason.trim() } });
      await refresh();
    });
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Order <span className="mono">{o.order_no}</span></h1>
          <p>
            <Link href={`/patients/view/?id=${o.patient_id}`}>{patientName(snap)}</Link> · <span className="mono">{snap.mrn}</span> · {sexLabel(snap.sex)} · {ageFrom(snap.birth_date)}
            {' · '}<Priority value={o.priority} /> · {time(o.created_at)} <SyncBadge unsynced={o.unsynced_changes} />
          </p>
        </div>
        <div className="actions">
          {o.status === 'cancelled' && <Status value="cancelled" />}
          {node && o.specimens.some((s) => s.status === 'to_collect') && (
            <button onClick={() => printLabels(o.specimens.filter((s) => s.status === 'to_collect'))}>Print labels</button>
          )}
          {node && can('report:issue') && o.items.some((i) => i.status === 'authorized' || i.status === 'reported') && (
            <button className="primary" disabled={action.busy} onClick={issue}>Issue report</button>
          )}
        </div>
      </div>
      <Alert kind="warn">{notice}</Alert>
      <Alert kind="ok">{printNotice}</Alert>
      <Alert>{action.error}</Alert>

      <div className="card flush">
        <div className="card-head">
          <h2>Tests</h2>
        </div>
        <table className="data">
          <thead><tr><th>Test</th><th>Department</th><th>Status</th><th>Due</th><th>Flags</th><th /></tr></thead>
          <tbody>
            {o.items.map((i) => {
              const flagged = i.results.filter((r) => r.flag && r.flag !== 'N');
              const overdue = i.due_at && !['authorized', 'reported', 'cancelled'].includes(i.status) && Date.parse(i.due_at) < Date.now();
              return (
                <tr key={i.id}>
                  <td><strong className="mono">{i.test_code}</strong> {i.test_name}{i.cancel_reason && <div className="small muted">Cancelled: {i.cancel_reason}</div>}</td>
                  <td>{i.department}</td>
                  <td><Status value={i.status} /></td>
                  <td className={overdue ? 'nowrap prio-stat' : 'nowrap'}>{i.due_at ? `${shortTime(i.due_at)}${overdue ? ' · overdue' : ''}` : '—'}</td>
                  <td>{flagged.length ? flagged.map((r) => <span key={r.parameter_code} className="nowrap" style={{ marginRight: 6, display: "inline-block" }}>{r.parameter_code} <Flag flag={r.flag} /></span>) : <span className="muted">—</span>}</td>
                  <td className="right nowrap">
                    {node && can('result:enter') && ['in_process', 'resulted', 'verified'].includes(i.status) && (
                      <Link className="btn small" href={`/results/?order=${o.id}&item=${i.id}`}>Results</Link>
                    )}{' '}
                    {node && can('order:cancel') && !i.cancelled && !['authorized', 'reported'].includes(i.status) && (
                      <button className="small ghost" onClick={() => cancelItem(i.id, i.test_name)}>Cancel</button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="grid-2" style={{ marginTop: 14 }}>
        <div className="card flush">
          <div className="card-head"><h2>Specimens</h2></div>
          <table className="data">
            <tbody>
              {o.specimens.map((s) => (
                <tr key={s.id}>
                  <td style={{ width: 180 }} className="barcode"><Barcode value={s.accession_no} height={32} /></td>
                  <td>
                    <div>{s.container}</div>
                    <div className="small muted">{s.specimen_type} · {o.items.filter((i) => s.item_ids.includes(i.id)).map((i) => i.test_code).join(', ')}</div>
                    {s.rejected_reason && <div className="small" style={{ color: 'var(--danger)' }}>Rejected: {s.rejected_reason.replace(/_/g, ' ')}</div>}
                  </td>
                  <td><Status value={s.status} /><div className="small muted">{s.received_at ? `Received ${shortTime(s.received_at)}` : s.collected_at ? `Collected ${shortTime(s.collected_at)}` : ''}</div></td>
                  <td className="right nowrap">
                    {node && s.status === 'to_collect' && can('specimen:collect') && <button className="small primary" onClick={() => setCollecting(s)}>Collect</button>}{' '}
                    {node && ['to_collect', 'collected', 'received'].includes(s.status) && can('specimen:reject') && <button className="small ghost" onClick={() => setRejecting(s)}>Reject</button>}{' '}
                    {node && <button className="small ghost" onClick={() => printLabels([s])}>Label</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="card flush">
          <div className="card-head"><h2>Reports</h2></div>
          {report.data?.versions.length ? (
            <table className="data">
              <tbody>
                {report.data.versions.map((v) => (
                  <tr key={v.id}>
                    <td>Version {v.n}</td>
                    <td><Status value={v.status} />{v.issued_offline && <span className="badge" style={{ marginLeft: 4 }}>Issued offline</span>}</td>
                    <td>{time(v.issued_at)}{v.change_note && <div className="small muted">{v.change_note}</div>}</td>
                    <td className="right nowrap"><button className="small" onClick={() => action.run(() => openPdf(v.id))}>Open PDF</button>{v.has_plain_copy && <button className="small ghost" title="The same report without the letterhead, for paper that already has it" onClick={() => action.run(() => openPdf(v.id, window.open('', '_blank'), 'plain'))}>Print on letterhead paper</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="empty">No report yet. A report can be issued once results are authorized.</div>
          )}
        </div>
      </div>

      <BillingCard orderId={o.id} />

      {(o.clinical.notes || o.referring_doctor || o.clinical.fasting_hours !== undefined || o.clinical.pregnant) && (
        <div className="card" style={{ marginTop: 14 }}>
          <h2>Clinical information</h2>
          <dl className="kv">
            {o.referring_doctor && (<><dt>Referred by</dt><dd>{o.referring_doctor}</dd></>)}
            {o.clinical.fasting_hours !== undefined && (<><dt>Fasting</dt><dd>{o.clinical.fasting_hours} h</dd></>)}
            {o.clinical.pregnant && (<><dt>Pregnancy</dt><dd>Pregnant</dd></>)}
            {o.clinical.notes && (<><dt>Notes</dt><dd>{o.clinical.notes}</dd></>)}
          </dl>
        </div>
      )}

      {collecting && <CollectDialog specimen={collecting} onClose={() => setCollecting(null)} onDone={refresh} />}
      {rejecting && <RejectDialog specimen={rejecting} onClose={() => setRejecting(null)} onDone={refresh} />}

      <div className="print-area" aria-hidden="true">
        {printing.map((s) => (
          <div className="label" key={s.id}>
            <strong>{patientName(snap)}</strong> · {snap.sex} · {ageFrom(snap.birth_date)}
            <br />
            {snap.mrn} · {o.items.filter((i) => s.item_ids.includes(i.id)).map((i) => i.test_code).join(' ')}
            <Barcode value={s.accession_no} height={30} />
            <span>{s.container}</span>
          </div>
        ))}
      </div>
    </>
  );
}

/** SPC-004: the tube must be scanned to confirm it is the right one. */
function CollectDialog({ specimen, onClose, onDone }: { specimen: OrderView['specimens'][number]; onClose: () => void; onDone: () => Promise<void> }) {
  const [scan, setScan] = useState('');
  const { busy, error, run } = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(() => api(`/specimens/${specimen.id}/collect`, { body: { accession: scan.trim() } }));
    if (ok !== undefined) {
      await onDone();
      onClose();
    }
  };
  return (
    <Dialog title={`Collect ${specimen.container}`} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="body">
          <p className="muted" style={{ marginTop: 0 }}>Label the tube, then scan its barcode to confirm.</p>
          <Alert>{error}</Alert>
          <label className="field">Scan barcode<input className="scan" value={scan} onChange={(e) => setScan(e.target.value)} autoFocus required /></label>
        </div>
        <footer>
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy || !scan.trim()}>Mark collected</button>
        </footer>
      </form>
    </Dialog>
  );
}

/** SPC-006: coded reason; recollection creates a new tube for the same tests. */
function RejectDialog({ specimen, onClose, onDone }: { specimen: OrderView['specimens'][number]; onClose: () => void; onDone: () => Promise<void> }) {
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [recollect, setRecollect] = useState(true);
  const { busy, error, run } = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(() => api(`/specimens/${specimen.id}/reject`, { body: { reason, note: note.trim() || undefined, recollect } }));
    if (ok !== undefined) {
      await onDone();
      onClose();
    }
  };
  return (
    <Dialog title={`Reject specimen ${specimen.accession_no}`} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="body">
          <Alert>{error}</Alert>
          <div className="form-grid">
            <label className="field wide">
              Reason
              <select value={reason} onChange={(e) => setReason(e.target.value)} required autoFocus>
                <option value="">Choose…</option>
                {REJECT_REASONS.map((r) => <option key={r} value={r}>{r.replace(/_/g, ' ')}</option>)}
              </select>
            </label>
            <label className="field wide">Note<input value={note} onChange={(e) => setNote(e.target.value)} /></label>
            <label className="check wide"><input type="checkbox" checked={recollect} onChange={(e) => setRecollect(e.target.checked)} /> Request a new specimen (recollection)</label>
          </div>
        </div>
        <footer>
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="danger" disabled={busy || !reason}>Reject</button>
        </footer>
      </form>
    </Dialog>
  );
}
