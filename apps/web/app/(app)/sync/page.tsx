'use client';

import { useEffect, useState } from 'react';
import { Alert, Dialog, Empty, Loading, useAction, useLoad } from '@/components/ui';
import { api } from '@/lib/api';
import { relative, time } from '@/lib/format';
import { useSession } from '@/lib/session';
import { currentUserId, send } from '@/lib/api';
import { discard, outbox, OutboxItem, replay, retry, workstation } from '@/lib/workstation';

const KIND: Record<string, string> = { patient: 'Registration', collect: 'Collection', results: 'Result entry' };

/** SYN-041: captures kept on this workstation while the branch server was unreachable. */
function ThisComputer() {
  const [items, setItems] = useState<OutboxItem[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const load = async () => setItems(await outbox());
    void load();
    const off = workstation.subscribe(() => void load());
    return () => { off(); };
  }, []);
  if (!items.length) return null;
  const me = currentUserId();
  const sendNow = async () => {
    setBusy(true);
    if (me) await replay(send, me);
    setBusy(false);
  };
  return (
    <div className="card flush" id="this-computer" style={{ marginBottom: 14 }}>
      <div className="card-head">
        <h2>On this computer, not saved to server ({items.length})</h2>
        <button className="small primary" disabled={busy} onClick={sendNow}>Send now</button>
      </div>
      <table className="data">
        <thead><tr><th>Captured</th><th>What</th><th>Status</th><th /></tr></thead>
        <tbody>
          {items.map((i) => (
            <tr key={i.id}>
              <td className="nowrap">{time(i.created_at)}</td>
              <td>{KIND[i.kind] ?? i.kind}<div className="small muted">{i.label}</div></td>
              <td>
                {i.state === 'pending' ? <span className="badge danger">Not saved to server</span> : <span className="badge warn">Refused by the server</span>}
                {i.user !== me && <div className="small muted">Waits for the person who captured it to sign in</div>}
                {i.error && <div className="small">{i.error}</div>}
              </td>
              <td className="right nowrap">
                {i.state === 'failed' && i.code === 'possible_duplicate' && (
                  <button className="small" onClick={() => retry(i.id, { ...(i.body as object), confirm_not_duplicate: true })}>Register anyway</button>
                )}
                {i.state === 'failed' && i.code !== 'possible_duplicate' && <button className="small" onClick={() => retry(i.id)}>Send again</button>}
                <button className="small ghost" onClick={() => window.confirm(`Discard "${i.label}"? It was never saved to the server and will be lost.`) && discard(i.id)}>Discard</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface Status {
  mode: 'node' | 'cloud';
  connection?: string;
  last_success_at?: string | null;
  last_error?: string | null;
  last_pull_at?: string | null;
  outbox?: { pending: number; accepted: number; conflict: number; rejected: number; superseded: number; oldest_pending_at: string | null };
  open_conflicts: number;
  feed_position?: number;
}
interface SyncEvent {
  event_id: string;
  aggregate: string;
  type: string;
  sync_status: string;
  status_detail: string | null;
  flags: string[];
  attempts: number;
  created_at: string;
}
interface Conflict {
  id: string;
  aggregate: string;
  kind: string;
  status: string;
  detail: Record<string, unknown>;
  incoming: Record<string, unknown>;
  created_at: string;
  resolution: string | null;
  note: string | null;
}
interface NodeRow {
  id: string;
  name: string;
  status: string;
  last_push_at: string | null;
  last_pull_at: string | null;
  events_behind: number;
  last_clock_skew_ms: number | null;
}

const CONNECTION_TEXT: Record<string, string> = {
  online: 'Online',
  syncing: 'Syncing',
  offline: 'Offline – saving locally',
  sync_error: 'Sync error',
  not_registered: 'Not registered',
};

const KIND_TEXT: Record<string, string> = {
  stale_version: 'Changed in two places',
  duplicate_id: 'Same record created twice',
  invalid_transition: 'Not allowed by the workflow',
  possible_duplicate: 'Possible duplicate patient',
  authorization_review: 'Signed by someone without rights',
  local_unsettled_local_changes: 'Waiting for the cloud to settle',
};

/** UI-015 / SYN-052: what is waiting, what failed, what conflicts, and when sync last worked. */
export default function SyncCenter() {
  const { me, can } = useSession();
  const status = useLoad(() => api<Status>('/sync/status'), []);
  const [filter, setFilter] = useState('pending');
  const details = can('sync:read');
  const events = useLoad(() => (details ? api<{ items: SyncEvent[] }>(`/sync/events?status=${filter}&limit=100`) : Promise.resolve({ items: [] as SyncEvent[] })), [filter]);
  const conflicts = useLoad(() => (details ? api<{ items: Conflict[] }>('/sync/conflicts?status=open') : Promise.resolve({ items: [] as Conflict[] })), []);
  const nodes = useLoad(() => (me.mode === 'cloud' && details ? api<{ items: NodeRow[] }>('/sync/nodes') : Promise.resolve({ items: [] as NodeRow[] })), []);
  const action = useAction();
  const [resolving, setResolving] = useState<Conflict | null>(null);
  const reloadStatus = status.reload;
  const reloadEvents = events.reload;

  useEffect(() => {
    const t = setInterval(() => { reloadStatus(); reloadEvents(); }, 5000);
    return () => clearInterval(t);
  }, [reloadStatus, reloadEvents]);

  const s = status.data;
  const syncNow = async () => {
    await action.run(() => api('/sync/run', { method: 'POST' }));
    await Promise.all([status.reload(), events.reload(), conflicts.reload()]);
  };
  const retry = async (id: string) => {
    await action.run(() => api(`/sync/events/${id}/retry`, { method: 'POST' }));
    await events.reload();
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Sync Center</h1>
          <p>{me.mode === 'node' ? 'This branch server and its connection to the cloud.' : 'Branch servers and their data reaching the cloud.'}</p>
        </div>
        {me.mode === 'node' && details && <button className="primary" disabled={action.busy} onClick={syncNow}>{action.busy ? 'Syncing…' : 'Sync now'}</button>}
      </div>
      <Alert>{status.error ?? action.error}</Alert>
      <ThisComputer />
      {!s ? (
        <Loading />
      ) : (
        <div className="grid-3">
          {s.mode === 'node' ? (
            <>
              <div className="card stat"><b>{CONNECTION_TEXT[s.connection ?? ''] ?? '—'}</b><span>Last successful sync {relative(s.last_success_at)}</span></div>
              <div className="card stat"><b>{s.outbox?.pending ?? 0}</b><span>Waiting to send{s.outbox?.oldest_pending_at ? ` · oldest ${relative(s.outbox.oldest_pending_at)}` : ''}</span></div>
              <div className="card stat"><b>{(s.outbox?.rejected ?? 0) + s.open_conflicts}</b><span>{s.outbox?.rejected ?? 0} rejected · {s.open_conflicts} conflicts</span></div>
            </>
          ) : (
            <>
              <div className="card stat"><b>{nodes.data?.items.filter((n) => n.status === 'active').length ?? '—'}</b><span>Active branch servers</span></div>
              <div className="card stat"><b>{s.feed_position ?? 0}</b><span>Changes accepted from all branches</span></div>
              <div className="card stat"><b>{s.open_conflicts}</b><span>Open conflicts and reviews</span></div>
            </>
          )}
        </div>
      )}
      {s?.last_error && s.connection !== 'online' && <div style={{ marginTop: 14 }}><Alert kind="warn">Last error: {s.last_error}</Alert></div>}

      {me.mode === 'cloud' && (
        <div className="card flush" style={{ marginTop: 14 }}>
          <div className="card-head"><h2>Branch servers</h2></div>
          {!nodes.data?.items.length ? <Empty>No branch servers enrolled.</Empty> : (
            <table className="data">
              <thead><tr><th>Name</th><th>Status</th><th>Last push</th><th>Last pull</th><th className="num">Behind</th><th>Clock</th></tr></thead>
              <tbody>
                {nodes.data.items.map((n) => (
                  <tr key={n.id}>
                    <td>{n.name}</td>
                    <td><span className={`badge ${n.status === 'active' ? 'ok' : ''}`}>{n.status}</span></td>
                    <td>{relative(n.last_push_at)}</td>
                    <td>{relative(n.last_pull_at)}</td>
                    <td className="num">{n.events_behind}</td>
                    <td className="small">{n.last_clock_skew_ms !== null && Math.abs(n.last_clock_skew_ms) > 300_000 ? <span className="badge warn">Clock off by {Math.round(n.last_clock_skew_ms / 60000)} min</span> : 'OK'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      <div className="card flush" style={{ marginTop: 14 }}>
        <div className="card-head"><h2>Conflicts and reviews</h2></div>
        {!conflicts.data?.items.length ? <Empty>Nothing needs a decision.</Empty> : (
          <table className="data">
            <thead><tr><th>What</th><th>Record</th><th>Since</th><th /></tr></thead>
            <tbody>
              {conflicts.data.items.map((c) => (
                <tr key={c.id}>
                  <td>{KIND_TEXT[c.kind] ?? c.kind}</td>
                  <td>{c.aggregate.replace(/_/g, ' ')}</td>
                  <td>{time(c.created_at)}</td>
                  <td className="right">{me.mode === 'cloud' && can('sync:resolve') && c.aggregate === 'sync_probe' && <button className="small" onClick={() => setResolving(c)}>Resolve…</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card flush" style={{ marginTop: 14 }}>
        <div className="card-head">
          <h2>{me.mode === 'node' ? 'Changes from this server' : 'Changes'}</h2>
          <select aria-label="Filter changes" value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="pending">Waiting to send</option>
            <option value="rejected">Rejected</option>
            <option value="conflict">Conflict</option>
            <option value="accepted">Accepted</option>
            <option value="applied">Received from the cloud</option>
          </select>
        </div>
        {!events.data ? <Loading /> : !events.data.items.length ? <Empty>None.</Empty> : (
          <table className="data">
            <thead><tr><th>Change</th><th>When</th><th className="num">Attempts</th><th>Detail</th><th /></tr></thead>
            <tbody>
              {events.data.items.map((e) => (
                <tr key={e.event_id}>
                  <td className="mono small">{e.type}</td>
                  <td>{time(e.created_at)}</td>
                  <td className="num">{e.attempts}</td>
                  <td className="small">{e.status_detail ?? ''}{e.flags.length ? ` ${e.flags.join(', ')}` : ''}</td>
                  <td className="right">{me.mode === 'node' && e.sync_status === 'rejected' && can('sync:resolve') && <button className="small" onClick={() => retry(e.event_id)}>Retry</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {resolving && <ResolveDialog conflict={resolving} onClose={() => setResolving(null)} onDone={() => { setResolving(null); conflicts.reload(); }} />}
    </>
  );
}

/** UI-016: side by side, then a decision with a note. Never last-write-wins. */
function ResolveDialog({ conflict, onClose, onDone }: { conflict: Conflict; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState('');
  const { busy, error, run } = useAction();
  const decide = async (choice: 'keep_current' | 'accept_incoming') => {
    if (await run(() => api(`/sync/conflicts/${conflict.id}/resolve`, { body: { choice, note } }))) onDone();
  };
  const current = (conflict.detail.current ?? {}) as Record<string, unknown>;
  return (
    <Dialog title={KIND_TEXT[conflict.kind] ?? conflict.kind} onClose={onClose} wide>
      <div className="body">
        <Alert>{error}</Alert>
        <div className="grid-2">
          <div><h3>In the cloud now</h3><pre className="small mono">{JSON.stringify(current, null, 2)}</pre></div>
          <div><h3>From the branch</h3><pre className="small mono">{JSON.stringify(conflict.incoming, null, 2)}</pre></div>
        </div>
        <label className="field">Note (required)<input value={note} onChange={(e) => setNote(e.target.value)} minLength={3} /></label>
      </div>
      <footer>
        <button onClick={onClose}>Cancel</button>
        <button disabled={busy || note.trim().length < 3} onClick={() => decide('keep_current')}>Keep cloud version</button>
        <button className="primary" disabled={busy || note.trim().length < 3} onClick={() => decide('accept_incoming')}>Accept branch version</button>
      </footer>
    </Dialog>
  );
}
