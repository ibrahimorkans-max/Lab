'use client';

import { useMemo, useState } from 'react';
import { Alert, Dialog, Loading, useAction, useLoad } from '@/components/ui';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';

interface Role { id: string; name: string; description: string | null; permissions: string[]; is_template: boolean; version: number }

const RESOURCE: Record<string, string> = {
  tenant: 'Lab', subscription: 'Subscription', branch: 'Branches', user: 'Users', role: 'Roles', device: 'Devices', audit: 'Audit log', patient: 'Patients',
  catalog: 'Test catalog', order: 'Orders', specimen: 'Specimens', result: 'Results', report: 'Reports', billing: 'Billing', inventory: 'Inventory',
  appointment: 'Appointments', sync: 'Sync', notification: 'Messages',
};

/** IAM-002/003: what each role may do. Built-in roles are templates the lab may edit. */
export default function RolesPage() {
  const { me, can } = useSession();
  const data = useLoad(() => api<{ items: Role[]; available_permissions: string[] }>('/roles'), []);
  const [editing, setEditing] = useState<Role | 'new' | null>(null);
  const cloud = me.mode === 'cloud';
  const all = data.data?.available_permissions ?? [];
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Roles</h1>
          <p>You can give only permissions you hold yourself. Changes reach the branch servers with the next sync.</p>
        </div>
        {cloud && can('role:manage') && <button className="primary" onClick={() => setEditing('new')}>Add role</button>}
      </div>
      <Alert>{data.error}</Alert>
      {!data.data ? <Loading /> : (
        <div className="role-grid">
          {data.data.items.map((r) => (
            <div key={r.id} className="card">
              <div className="card-row"><h2>{r.name}</h2>{r.is_template && <span className="badge">built-in</span>}</div>
              <p className="small muted">{r.description}</p>
              <p className="small">{r.permissions.length} of {all.length} permissions</p>
              <button className="small" onClick={() => setEditing(r)}>{cloud && can('role:manage') ? 'Edit' : 'View'}</button>
            </div>
          ))}
        </div>
      )}
      {editing && <RoleDialog role={editing === 'new' ? null : editing} all={all} readOnly={!cloud || !can('role:manage')}
        onClose={() => setEditing(null)} onDone={() => { setEditing(null); data.reload(); }} />}
    </>
  );
}

function RoleDialog({ role, all, readOnly, onClose, onDone }: { role: Role | null; all: string[]; readOnly: boolean; onClose: () => void; onDone: () => void }) {
  const { me } = useSession();
  const [name, setName] = useState(role?.name ?? '');
  const [description, setDescription] = useState(role?.description ?? '');
  const [perms, setPerms] = useState<string[]>(role?.permissions ?? []);
  const { busy, error, run } = useAction();
  const mine = useMemo(() => new Set(me.permissions.map((p) => p.permission)), [me.permissions]);
  const groups = useMemo(() => {
    const g: Record<string, string[]> = {};
    for (const p of all) (g[p.split(':')[0]] ??= []).push(p);
    return g;
  }, [all]);
  const save = async () => {
    const body = { name, description, permissions: perms };
    const ok = await run(() => (role ? api(`/roles/${role.id}`, { method: 'PATCH', body, headers: { 'If-Match': `"${role.version}"` } }) : api('/roles', { body })));
    if (ok) onDone();
  };
  return (
    <Dialog title={role ? role.name : 'New role'} onClose={onClose} wide>
      <div className="body">
        <Alert>{error}</Alert>
        <div className="form-grid">
          <label className="field">Name<input value={name} disabled={readOnly} onChange={(e) => setName(e.target.value)} /></label>
          <label className="field wide">Description<input value={description} disabled={readOnly} onChange={(e) => setDescription(e.target.value)} /></label>
        </div>
        <div className="perm-grid">
          {Object.entries(groups).map(([res, ps]) => (
            <fieldset key={res}>
              <legend>{RESOURCE[res] ?? res}</legend>
              {ps.map((p) => (
                <label key={p} className="check" title={!mine.has(p) ? 'You do not hold this permission, so you cannot give it' : undefined}>
                  <input type="checkbox" disabled={readOnly || (!mine.has(p) && !perms.includes(p))} checked={perms.includes(p)}
                    onChange={(e) => setPerms(e.target.checked ? [...perms, p] : perms.filter((x) => x !== p))} />
                  {p.split(':')[1].replace(/_/g, ' ')}
                </label>
              ))}
            </fieldset>
          ))}
        </div>
        {!readOnly && role && <p className="small muted">Saving asks for your password. Everyone with this role gets the change.</p>}
      </div>
      <footer><button onClick={onClose}>{readOnly ? 'Close' : 'Cancel'}</button>{!readOnly && <button className="primary" disabled={busy || name.trim().length < 2} onClick={save}>Save</button>}</footer>
    </Dialog>
  );
}
