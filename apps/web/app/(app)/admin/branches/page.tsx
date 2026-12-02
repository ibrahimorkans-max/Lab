'use client';

import { FormEvent, useState } from 'react';
import { Alert, Dialog, Empty, Loading, useAction, useLoad } from '@/components/ui';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';

interface Branch {
  id: string; code: string; name: string; kind: 'lab' | 'collection_center'; parent_branch_id: string | null;
  address: { line1?: string; city?: string } | null; phone: string | null; timezone: string | null; version: number;
}

/** BRN-001..: labs and collection centres. Each one gets its own branch server. */
export default function BranchesPage() {
  const { me, can } = useSession();
  const list = useLoad(() => api<{ items: Branch[] }>('/branches'), []);
  const [editing, setEditing] = useState<Branch | 'new' | null>(null);
  const [enrolled, setEnrolled] = useState<{ branch: string; token: string; expires: string } | null>(null);
  const action = useAction();
  const enrol = async (b: Branch) => {
    const name = window.prompt(`Name for the new branch server of ${b.name}`, `${b.name} server`);
    if (!name || name.trim().length < 2) return;
    const r = await action.run(() => api<{ enrollment_token: string; enrollment_expires_at: string }>('/sync/nodes', { body: { branch_id: b.id, name: name.trim() } }));
    if (r) setEnrolled({ branch: b.name, token: r.enrollment_token, expires: r.enrollment_expires_at });
  };
  const cloud = me.mode === 'cloud';
  const items = list.data?.items ?? [];
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Branches</h1>
          <p>Each branch keeps its own patients, orders and money on its branch server. The code appears in every number it issues.</p>
        </div>
        {cloud && can('branch:manage') && <button className="primary" onClick={() => setEditing('new')}>Add branch</button>}
      </div>
      <Alert>{action.error ?? list.error}</Alert>
      <div className="card flush">
        {!list.data ? <Loading /> : !items.length ? <Empty>No branches.</Empty> : (
          <table className="data">
            <thead><tr><th>Code</th><th>Name</th><th>Kind</th><th>Sends samples to</th><th>Phone</th><th>Time zone</th><th /></tr></thead>
            <tbody>
              {items.map((b) => (
                <tr key={b.id}>
                  <td className="mono">{b.code}</td>
                  <td>{b.name}{b.address?.line1 && <div className="small muted">{[b.address.line1, b.address.city].filter(Boolean).join(', ')}</div>}</td>
                  <td className="small">{b.kind === 'lab' ? 'Laboratory' : 'Collection centre'}</td>
                  <td className="small">{items.find((p) => p.id === b.parent_branch_id)?.name ?? '—'}</td>
                  <td className="small">{b.phone ?? '—'}</td>
                  <td className="small">{b.timezone ?? 'Lab default'}</td>
                  <td className="right nowrap">
                    {cloud && can('device:manage') && <button className="small ghost" onClick={() => enrol(b)}>Enrol server</button>}
                    {cloud && can('branch:manage') && <button className="small" onClick={() => setEditing(b)}>Edit</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {cloud && <p className="small muted" style={{ marginTop: 10 }}>After adding a branch, choose Enrol server and run the branch server installer there with the token.</p>}
      {enrolled && (
        <Dialog title={`Branch server for ${enrolled.branch}`} onClose={() => setEnrolled(null)} wide>
          <div className="body">
            <Alert kind="warn">Copy this token now; it is shown once and works until {new Date(enrolled.expires).toLocaleString()}.</Alert>
            <pre className="mono small" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', background: 'var(--surface-2)', padding: 10, borderRadius: 6 }}>{enrolled.token}</pre>
            <p className="small">On the branch server: <code>install.ps1 -Cloud {typeof location !== 'undefined' ? location.origin : ''} -Token &lt;token&gt;</code> (or install.sh on Linux).</p>
          </div>
          <footer><button className="primary" onClick={() => setEnrolled(null)}>Done</button></footer>
        </Dialog>
      )}
      {editing && <BranchDialog branch={editing === 'new' ? null : editing} labs={items.filter((b) => b.kind === 'lab')} onClose={() => setEditing(null)} onDone={() => { setEditing(null); list.reload(); }} />}
    </>
  );
}

function BranchDialog({ branch, labs, onClose, onDone }: { branch: Branch | null; labs: Branch[]; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({
    code: branch?.code ?? '', name: branch?.name ?? '', kind: branch?.kind ?? 'lab', parent_branch_id: branch?.parent_branch_id ?? '',
    line1: branch?.address?.line1 ?? '', city: branch?.address?.city ?? '', phone: branch?.phone ?? '', timezone: branch?.timezone ?? '',
  });
  const { busy, error, run } = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const common = { name: f.name, address: { line1: f.line1 || undefined, city: f.city || undefined }, phone: f.phone || undefined, timezone: f.timezone || undefined };
    const req = branch
      ? api(`/branches/${branch.id}`, { method: 'PATCH', body: common, headers: { 'If-Match': `"${branch.version}"` } })
      : api('/branches', { body: { ...common, code: f.code.toUpperCase(), kind: f.kind, parent_branch_id: f.parent_branch_id || undefined } });
    if (await run(() => req)) onDone();
  };
  return (
    <Dialog title={branch ? `Edit ${branch.code}` : 'Add branch'} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="body">
          <Alert>{error}</Alert>
          <div className="form-grid">
            <label className="field">Code<input required disabled={!!branch} pattern="[A-Za-z0-9]{2,6}" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} /><span className="hint">2-6 letters or digits; cannot change later</span></label>
            <label className="field">Name<input required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
            {!branch && (
              <label className="field">Kind
                <select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as Branch['kind'] })}><option value="lab">Laboratory</option><option value="collection_center">Collection centre</option></select>
              </label>
            )}
            {!branch && f.kind === 'collection_center' && (
              <label className="field">Sends samples to<select value={f.parent_branch_id} onChange={(e) => setF({ ...f, parent_branch_id: e.target.value })}><option value="">Choose…</option>{labs.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></label>
            )}
            <label className="field wide">Address<input value={f.line1} onChange={(e) => setF({ ...f, line1: e.target.value })} /></label>
            <label className="field">City<input value={f.city} onChange={(e) => setF({ ...f, city: e.target.value })} /></label>
            <label className="field">Phone<input value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></label>
            <label className="field">Time zone<input value={f.timezone} onChange={(e) => setF({ ...f, timezone: e.target.value })} placeholder="e.g. Asia/Karachi" /><span className="hint">Empty: the lab&apos;s time zone</span></label>
          </div>
        </div>
        <footer><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy}>Save</button></footer>
      </form>
    </Dialog>
  );
}
