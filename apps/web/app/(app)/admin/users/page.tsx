'use client';

import { FormEvent, useState } from 'react';
import { Alert, Dialog, Empty, Loading, useAction, useLoad } from '@/components/ui';
import { api } from '@/lib/api';
import { shortTime } from '@/lib/format';
import { useSession } from '@/lib/session';

interface User { id: string; username: string; email: string | null; display_name: string; qualification: string | null; status: string; mfa_enabled: boolean; version: number; created_at: string }
interface Grant { role_id: string; name: string; all_branches: boolean; branch_ids: string[]; valid_from: string | null; valid_until: string | null }
interface Role { id: string; name: string }
interface Branch { id: string; code: string; name: string }

/** IAM-001..007: people, what they may do, and where. Changes are made in the cloud and reach every branch server. */
export default function UsersPage() {
  const { me, can } = useSession();
  const users = useLoad(() => api<{ items: User[] }>('/users'), []);
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<User | null>(null);
  const [creating, setCreating] = useState(false);
  const cloud = me.mode === 'cloud';
  const shown = (users.data?.items ?? []).filter((u) => !q || `${u.display_name} ${u.username} ${u.email ?? ''}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Users</h1>
          <p>{cloud ? 'Accounts, roles and branches. Changes reach the branch servers with the next sync.' : 'Read-only here. Manage users in the cloud.'}</p>
        </div>
        <div className="btn-row">
          <input placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search users" />
          {cloud && can('user:manage') && <button className="primary" onClick={() => setCreating(true)}>Add user</button>}
        </div>
      </div>
      <Alert>{users.error}</Alert>
      <div className="card flush">
        {!users.data ? <Loading /> : !shown.length ? <Empty>No users.</Empty> : (
          <table className="data">
            <thead><tr><th>Name</th><th>Username</th><th>Email</th><th>Status</th><th>Since</th></tr></thead>
            <tbody>
              {shown.map((u) => (
                <tr key={u.id} className="clickable" onClick={() => setOpen(u)}>
                  <td><b>{u.display_name}</b>{u.qualification && <div className="small muted">{u.qualification}</div>}</td>
                  <td className="mono">{u.username}</td>
                  <td className="small">{u.email ?? '—'}</td>
                  <td><span className={`badge ${u.status === 'active' ? 'ok' : 'danger'}`}>{u.status}</span>{u.mfa_enabled && <span className="badge" style={{ marginLeft: 4 }}>MFA</span>}</td>
                  <td className="small">{shortTime(u.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {creating && <CreateUser onClose={() => setCreating(false)} onDone={() => { setCreating(false); users.reload(); }} />}
      {open && <UserDialog user={open} cloud={cloud} onClose={() => setOpen(null)} onChanged={() => users.reload()} />}
    </>
  );
}

function useRefs() {
  const roles = useLoad(() => api<{ items: Role[] }>('/roles'), []);
  const branches = useLoad(() => api<{ items: Branch[] }>('/branches'), []);
  return { roles: roles.data?.items ?? [], branches: branches.data?.items ?? [] };
}

function GrantEditor({ roles, branches, onAdd, busy }: { roles: Role[]; branches: Branch[]; onAdd: (g: { role_id: string; all_branches?: boolean; branch_ids?: string[]; valid_until?: string }) => void; busy?: boolean }) {
  const [roleId, setRoleId] = useState('');
  const [all, setAll] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [until, setUntil] = useState('');
  const ok = roleId && (all || picked.length);
  return (
    <div className="grant-editor">
      <label className="field">Role<select value={roleId} onChange={(e) => setRoleId(e.target.value)}><option value="">Choose…</option>{roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select></label>
      <div>
        <div className="small muted" style={{ marginBottom: 4 }}>Branches</div>
        <label className="check"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />All branches, including new ones</label>
        {!all && branches.map((b) => (
          <label key={b.id} className="check" style={{ marginLeft: 10 }}>
            <input type="checkbox" checked={picked.includes(b.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, b.id] : picked.filter((x) => x !== b.id))} />{b.code}
          </label>
        ))}
      </div>
      <label className="field">Until (optional)<input type="date" value={until} onChange={(e) => setUntil(e.target.value)} /></label>
      <button type="button" disabled={!ok || busy} onClick={() => {
        onAdd({ role_id: roleId, ...(all ? { all_branches: true } : { branch_ids: picked }), ...(until ? { valid_until: new Date(`${until}T23:59:59`).toISOString() } : {}) });
        setRoleId(''); setPicked([]); setAll(false); setUntil('');
      }}>Add role</button>
    </div>
  );
}

function CreateUser({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { roles, branches } = useRefs();
  const [f, setF] = useState({ username: '', display_name: '', email: '', qualification: '', password: '' });
  const [grants, setGrants] = useState<{ role_id: string; all_branches?: boolean; branch_ids?: string[]; valid_until?: string }[]>([]);
  const { busy, error, run } = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = { ...f, email: f.email || undefined, qualification: f.qualification || undefined, roles: grants };
    if (await run(() => api('/users', { body }))) onDone();
  };
  const roleName = (id: string) => roles.find((r) => r.id === id)?.name ?? id;
  const branchCodes = (ids?: string[]) => (ids ?? []).map((id) => branches.find((b) => b.id === id)?.code ?? '?').join(', ');
  return (
    <Dialog title="Add user" onClose={onClose} wide>
      <form onSubmit={submit}>
        <div className="body">
          <Alert>{error}</Alert>
          <div className="form-grid">
            <label className="field">Full name<input required value={f.display_name} onChange={(e) => setF({ ...f, display_name: e.target.value })} /></label>
            <label className="field">Username<input required pattern="[a-zA-Z0-9._\-]{3,40}" value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} autoComplete="off" /></label>
            <label className="field">Email<input type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /><span className="hint">Needed for critical-value alerts</span></label>
            <label className="field">Qualification<input value={f.qualification} onChange={(e) => setF({ ...f, qualification: e.target.value })} placeholder="Printed under signatures" /></label>
            <label className="field">First password<input type="password" required minLength={10} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} autoComplete="new-password" /><span className="hint">At least 10 characters; give it to them in person</span></label>
          </div>
          <h3 style={{ marginTop: 14 }}>Roles</h3>
          {grants.map((g, i) => (
            <p key={i} className="small">{roleName(g.role_id)} · {g.all_branches ? 'all branches' : branchCodes(g.branch_ids)}{g.valid_until ? ` · until ${g.valid_until.slice(0, 10)}` : ''} <button type="button" className="small ghost" onClick={() => setGrants(grants.filter((_, j) => j !== i))}>Remove</button></p>
          ))}
          <GrantEditor roles={roles} branches={branches} onAdd={(g) => setGrants([...grants, g])} />
        </div>
        <footer><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy}>Create user</button></footer>
      </form>
    </Dialog>
  );
}

function UserDialog({ user, cloud, onClose, onChanged }: { user: User; cloud: boolean; onClose: () => void; onChanged: () => void }) {
  const { can, me } = useSession();
  const detail = useLoad(() => api<User & { roles: Grant[] }>(`/users/${user.id}`), [user.id]);
  const { roles, branches } = useRefs();
  const [edit, setEdit] = useState<{ display_name: string; email: string; qualification: string } | null>(null);
  const action = useAction();
  const d = detail.data;
  const manage = cloud && can('user:manage');
  const reload = async () => { await detail.reload(); onChanged(); };
  const branchCodes = (ids: string[]) => ids.map((id) => branches.find((b) => b.id === id)?.code ?? '?').join(', ');

  const save = async () => {
    if (edit && d && (await action.run(() => api(`/users/${user.id}`, { method: 'PATCH', body: edit, headers: { 'If-Match': `"${d.version}"` } })))) { setEdit(null); reload(); }
  };
  const status = async (to: 'disable' | 'enable') => {
    const reason = window.prompt(to === 'disable' ? `Disable ${user.display_name}? They are signed out everywhere. Reason:` : `Enable ${user.display_name} again? Reason:`);
    if (reason && reason.trim().length >= 3 && (await action.run(() => api(`/users/${user.id}/${to}`, { body: { reason: reason.trim() } }).then(() => true)))) reload();
  };
  const reset = async () => {
    const password = window.prompt(`New password for ${user.display_name} (at least 10 characters). Tell them in person; their sessions end now.`);
    if (!password) return;
    if (await action.run(() => api(`/users/${user.id}/password`, { body: { password, reason: 'Password reset by an administrator' } }).then(() => true))) window.alert('Password changed. They must sign in again everywhere.');
  };
  const grant = async (g: { role_id: string }) => {
    if (await action.run(() => api(`/users/${user.id}/roles`, { body: g }))) reload();
  };
  const revoke = async (g: Grant) => {
    if (window.confirm(`Remove the role ${g.name}?`) && (await action.run(() => api(`/users/${user.id}/roles/${g.role_id}`, { method: 'DELETE' }).then(() => true)))) reload();
  };

  return (
    <Dialog title={user.display_name} onClose={onClose} wide>
      <div className="body">
        <Alert>{action.error ?? detail.error}</Alert>
        {!d ? <Loading /> : (
          <>
            {edit ? (
              <div className="form-grid">
                <label className="field">Full name<input value={edit.display_name} onChange={(e) => setEdit({ ...edit, display_name: e.target.value })} /></label>
                <label className="field">Email<input type="email" value={edit.email} onChange={(e) => setEdit({ ...edit, email: e.target.value })} /></label>
                <label className="field">Qualification<input value={edit.qualification} onChange={(e) => setEdit({ ...edit, qualification: e.target.value })} /></label>
                <div className="btn-row"><button className="primary" onClick={save} disabled={action.busy}>Save</button><button onClick={() => setEdit(null)}>Cancel</button></div>
              </div>
            ) : (
              <p>
                <span className="mono">{d.username}</span> · {d.email ?? 'no email'}{d.qualification ? ` · ${d.qualification}` : ''} · <span className={`badge ${d.status === 'active' ? 'ok' : 'danger'}`}>{d.status}</span>
                {manage && <button className="small ghost" style={{ marginLeft: 8 }} onClick={() => setEdit({ display_name: d.display_name, email: d.email ?? '', qualification: d.qualification ?? '' })}>Edit</button>}
              </p>
            )}
            <h3 style={{ marginTop: 12 }}>Roles</h3>
            {!d.roles.length ? <p className="muted">No roles: this person can sign in but do nothing.</p> : (
              <table className="data compact">
                <tbody>
                  {d.roles.map((g) => (
                    <tr key={g.role_id}>
                      <td><b>{g.name}</b></td>
                      <td className="small">{g.all_branches ? 'All branches' : branchCodes(g.branch_ids)}{g.valid_until ? ` · until ${g.valid_until.slice(0, 10)}` : ''}</td>
                      <td className="right">{cloud && can('role:manage') && <button className="small ghost" onClick={() => revoke(g)}>Remove</button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {cloud && can('role:manage') && <><h3 style={{ marginTop: 12 }}>Give a role</h3><GrantEditor roles={roles} branches={branches} onAdd={grant} busy={action.busy} /></>}
            <p className="small muted" style={{ marginTop: 12 }}>Role changes, disabling and password resets ask for your password.</p>
          </>
        )}
      </div>
      <footer>
        {manage && d && user.id !== me.id && (
          <>
            <button onClick={reset}>Set new password</button>
            {d.status === 'active' ? <button className="danger" onClick={() => status('disable')}>Disable</button> : <button onClick={() => status('enable')}>Enable</button>}
          </>
        )}
        <button onClick={onClose}>Close</button>
      </footer>
    </Dialog>
  );
}
