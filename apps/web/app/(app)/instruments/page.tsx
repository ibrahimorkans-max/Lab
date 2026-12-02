'use client';

import { FormEvent, useState } from 'react';
import { Alert, Dialog, Empty, Loading, useAction, useLoad } from '@/components/ui';
import { api } from '@/lib/api';
import { relative, shortTime } from '@/lib/format';
import { useSession } from '@/lib/session';

interface Mapping {
  instrument_code: string;
  test_code: string;
  parameter_code: string;
  factor?: number;
}
interface Analyzer {
  id: string;
  code: string;
  name: string;
  model: string;
  protocol: string;
  status: string;
  version: number;
  mappings: Mapping[];
  last_message_at: string | null;
  messages_24h: number;
  imported_24h: number;
  quarantined: number;
  duplicates_24h: number;
}
interface Message {
  id: string;
  analyzer_code: string;
  status: string;
  detail: string | null;
  accessions: string[];
  stored_at: string;
  raw: string;
}
interface Preset {
  model: string;
  label: string;
  note: string;
}
interface Catalog {
  tests: { code: string; name: string; parameters: { code: string; name: string; type: string; unit?: string }[] }[];
}

interface AgentRow { id: string; name: string; status: string; last_seen_at: string | null; hostname: string | null; cert_not_after: string | null; enrolled: boolean; awaiting_enrollment: boolean }
interface Enrollment { id: string; name: string; enrollment_code: string; expires_in: number; ca_fingerprint: string }

/** UI-020 / INS-010: analyzers, their health, and the messages waiting for a person. */
export default function InstrumentsPage() {
  const { can } = useSession();
  const analyzers = useLoad(() => api<{ items: Analyzer[] }>('/instruments/analyzers'), []);
  const quarantine = useLoad(() => api<{ items: Message[] }>('/instruments/messages?status=quarantined'), []);
  const manage = can('device:manage');
  const agents = useLoad(() => (manage ? api<{ items: AgentRow[] }>('/instruments/agents') : Promise.resolve({ items: [] as AgentRow[] })), []);
  const [editing, setEditing] = useState<Analyzer | null>(null);
  const [adding, setAdding] = useState(false);
  const [newAgent, setNewAgent] = useState<Enrollment | null>(null);
  const [viewing, setViewing] = useState<Message | null>(null);
  const action = useAction();

  const reprocess = async (id: string) => {
    const r = await action.run(() => api<{ status: string; detail?: string }>(`/instruments/messages/${id}/reprocess`, { method: 'POST' }));
    if (r) await Promise.all([quarantine.reload(), analyzers.reload()]);
  };
  const discard = async (id: string) => {
    const reason = window.prompt('Why discard this message? (e.g. tube from another lab, QC sample)');
    if (reason && reason.trim().length >= 3 && (await action.run(() => api(`/instruments/messages/${id}/discard`, { body: { reason: reason.trim() } }).then(() => true)))) await quarantine.reload();
  };
  const addAgent = async () => {
    const name = window.prompt('Name for the new agent (e.g. "Haematology bench PC")');
    if (!name || name.trim().length < 2) return;
    const r = await action.run(() => api<Enrollment>('/instruments/agents', { body: { name: name.trim() } }));
    if (r) {
      setNewAgent(r);
      await agents.reload();
    }
  };

  const reenroll = async (g: AgentRow) => {
    if (!window.confirm(`New enrolment code for "${g.name}"? Its current certificate stops working; enrol it again on its computer.`)) return;
    const r = await action.run(() => api<Enrollment>(`/instruments/agents/${g.id}/enrollment`, { method: 'POST' }));
    if (r) {
      setNewAgent(r);
      await agents.reload();
    }
  };
  const revokeAgent = async (id: string, name: string) => {
    if (!window.confirm(`Revoke "${name}"? Its certificate stops working at once.`)) return;
    if (await action.run(() => api(`/instruments/agents/${id}/revoke`, { method: 'POST' }).then(() => true))) await agents.reload();
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Instruments</h1>
          <p>Analyzers send results through the Device Agent. Results arrive as &ldquo;entered&rdquo; and still need verification.</p>
        </div>
        {manage && <button className="primary" onClick={() => setAdding(true)}>Add analyzer</button>}
      </div>
      <Alert>{action.error ?? analyzers.error}</Alert>

      <div className="card flush">
        <div className="card-head"><h2>Analyzers</h2></div>
        {!analyzers.data ? <Loading /> : !analyzers.data.items.length ? <Empty>No analyzers yet.</Empty> : (
          <table className="data">
            <thead><tr><th>Code</th><th>Analyzer</th><th>Protocol</th><th>Last message</th><th className="num">Today</th><th className="num">Imported</th><th className="num">Duplicates</th><th className="num">Waiting</th><th /></tr></thead>
            <tbody>
              {analyzers.data.items.map((a) => {
                const quiet = !a.last_message_at || Date.now() - Date.parse(a.last_message_at) > 4 * 3600_000;
                return (
                  <tr key={a.id}>
                    <td className="mono">{a.code}</td>
                    <td>{a.name}{a.status !== 'active' && <span className="badge" style={{ marginLeft: 6 }}>inactive</span>}<div className="small muted">{a.mappings.length} test code{a.mappings.length === 1 ? '' : 's'} mapped</div></td>
                    <td className="small">{a.protocol.toUpperCase()}</td>
                    <td className={quiet ? 'muted' : ''}>{relative(a.last_message_at)}</td>
                    <td className="num">{a.messages_24h}</td>
                    <td className="num">{a.imported_24h}</td>
                    <td className="num">{a.duplicates_24h}</td>
                    <td className="num">{a.quarantined ? <span className="badge warn">{a.quarantined}</span> : 0}</td>
                    <td className="right">{manage && <button className="small" onClick={() => setEditing(a)}>Test codes…</button>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <div className="card flush" style={{ marginTop: 14 }}>
        <div className="card-head"><h2>Waiting for a person</h2><span className="small muted">Nothing here was imported. Fix the cause, then process again.</span></div>
        {!quarantine.data ? <Loading /> : !quarantine.data.items.length ? <Empty>Every message was imported.</Empty> : (
          <table className="data">
            <thead><tr><th>Received</th><th>Analyzer</th><th>Barcode</th><th>Why</th><th /></tr></thead>
            <tbody>
              {quarantine.data.items.map((m) => (
                <tr key={m.id}>
                  <td className="nowrap">{shortTime(m.stored_at)}</td>
                  <td className="mono">{m.analyzer_code}</td>
                  <td className="mono small">{m.accessions.join(', ') || '—'}</td>
                  <td>{m.detail}</td>
                  <td className="right nowrap">
                    <button className="small ghost" onClick={() => setViewing(m)}>Message</button>
                    {can('result:enter') && (<><button className="small" disabled={action.busy} onClick={() => reprocess(m.id)}>Process again</button> <button className="small ghost" onClick={() => discard(m.id)}>Discard</button></>)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {manage && (
        <div className="card flush" style={{ marginTop: 14 }}>
          <div className="card-head"><h2>Device Agents</h2><button className="small" onClick={addAgent}>Add agent</button></div>
          {!agents.data?.items.length ? <Empty>No agents. Add one, then enrol it on the computer next to the analyzers.</Empty> : (
            <table className="data">
              <tbody>
                {agents.data.items.map((g) => (
                  <tr key={g.id}>
                    <td>{g.name}{g.hostname && <div className="small muted">{g.hostname}</div>}</td>
                    <td>
                      {g.status !== 'active' ? <span className="badge">revoked</span>
                        : g.enrolled ? <span className="badge ok">enrolled</span>
                        : g.awaiting_enrollment ? <span className="badge warn">waiting for enrolment</span> : <span className="badge">code expired</span>}
                      {g.cert_not_after && <div className="small muted">certificate until {new Date(g.cert_not_after).toLocaleDateString()}</div>}
                    </td>
                    <td>Last seen {relative(g.last_seen_at)}</td>
                    <td className="right nowrap">
                      <button className="small ghost" onClick={() => reenroll(g)}>New code</button>
                      {g.status === 'active' && <button className="small ghost" onClick={() => revokeAgent(g.id, g.name)}>Revoke</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {adding && <AddAnalyzer onClose={() => setAdding(false)} onDone={() => { setAdding(false); analyzers.reload(); }} />}
      {editing && <MappingEditor analyzer={editing} onClose={() => setEditing(null)} onDone={() => { setEditing(null); analyzers.reload(); }} />}
      {newAgent && (
        <Dialog title={`Agent "${newAgent.name}" created`} onClose={() => setNewAgent(null)} wide>
          <div className="body">
            <Alert kind="warn">This enrolment code is shown once and works once, for 24 hours. The agent creates its own key; only its certificate comes from this branch server.</Alert>
            <p>On the computer next to the analyzers, run:</p>
            <pre className="mono small" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', background: 'var(--surface-2)', padding: 10, borderRadius: 6 }}>
              {`lims-agent enroll -node https://${typeof location !== 'undefined' ? location.hostname : '<branch server>'}:8443 -data C:\\ProgramData\\LIMS\\agent -code ${newAgent.enrollment_code}`}
            </pre>
            <p className="small muted">Then list its analyzers and printers in agent.json and run <code>lims-agent install -config agent.json</code> (Windows service) or enable the systemd unit on Linux. The code ends with this server&apos;s certificate fingerprint, which the agent checks before sending anything.</p>
          </div>
          <footer><button className="primary" onClick={() => setNewAgent(null)}>Done</button></footer>
        </Dialog>
      )}
      {viewing && (
        <Dialog title={`Message from ${viewing.analyzer_code}`} onClose={() => setViewing(null)} wide>
          <div className="body">
            <p className="muted" style={{ marginTop: 0 }}>{viewing.detail}</p>
            <pre className="mono small" style={{ whiteSpace: 'pre-wrap', maxHeight: 360, overflow: 'auto', background: 'var(--surface-2)', padding: 10, borderRadius: 6 }}>{viewing.raw.replace(/\r/g, '\n')}</pre>
          </div>
          <footer><button onClick={() => setViewing(null)}>Close</button></footer>
        </Dialog>
      )}
    </>
  );
}

function AddAnalyzer({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const presets = useLoad(() => api<{ items: Preset[] }>('/instruments/presets'), []);
  const [f, setF] = useState({ code: '', name: '', model: '' });
  const { busy, error, run } = useAction();
  const preset = presets.data?.items.find((p) => p.model === f.model);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (await run(() => api('/instruments/analyzers', { body: { ...f, code: f.code.toUpperCase() } }))) onDone();
  };
  return (
    <Dialog title="Add analyzer" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="body">
          <Alert>{error}</Alert>
          <div className="form-grid">
            <label className="field">Code<input value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} required pattern="[A-Za-z0-9_\-]{2,20}" placeholder="XN1" /><span className="hint">Same code as in the agent configuration</span></label>
            <label className="field">Name<input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} required /></label>
            <label className="field wide">
              Model
              <select value={f.model} onChange={(e) => setF({ ...f, model: e.target.value })} required>
                <option value="">Choose…</option>
                {presets.data?.items.map((p) => <option key={p.model} value={p.model}>{p.label}</option>)}
              </select>
            </label>
          </div>
          {preset && <Alert kind="info">{preset.note} Validate with real messages during installation.</Alert>}
        </div>
        <footer><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy}>Add</button></footer>
      </form>
    </Dialog>
  );
}

/** INS-005: which analyzer code feeds which catalog parameter, and the unit factor. */
function MappingEditor({ analyzer, onClose, onDone }: { analyzer: Analyzer; onClose: () => void; onDone: () => void }) {
  const catalog = useLoad(() => api<Catalog>('/catalog'), []);
  const [rows, setRows] = useState<Mapping[]>(analyzer.mappings.length ? analyzer.mappings : [{ instrument_code: '', test_code: '', parameter_code: '' }]);
  const { busy, error, run } = useAction();
  const params = (test: string) => catalog.data?.tests.find((t) => t.code === test)?.parameters.filter((p) => p.type !== 'calculated') ?? [];
  const set = (i: number, patch: Partial<Mapping>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const save = async () => {
    const mappings = rows.filter((r) => r.instrument_code.trim()).map((r) => ({ ...r, instrument_code: r.instrument_code.trim(), factor: r.factor ? Number(r.factor) : undefined }));
    if (await run(() => api(`/instruments/analyzers/${analyzer.id}`, { method: 'PATCH', body: { mappings }, headers: { 'If-Match': `"${analyzer.version}"` } }))) onDone();
  };
  return (
    <Dialog title={`Test codes · ${analyzer.name}`} onClose={onClose} wide>
      <div className="body">
        <Alert>{error}</Alert>
        {!catalog.data ? <Loading /> : (
          <table className="data">
            <thead><tr><th>Analyzer code</th><th>Test</th><th>Parameter</th><th>Factor</th><th /></tr></thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i}>
                  <td><input aria-label="Analyzer code" value={r.instrument_code} onChange={(e) => set(i, { instrument_code: e.target.value })} style={{ width: 110 }} /></td>
                  <td>
                    <select aria-label="Test" value={r.test_code} onChange={(e) => set(i, { test_code: e.target.value, parameter_code: '' })}>
                      <option value="">Choose…</option>
                      {catalog.data!.tests.map((t) => <option key={t.code} value={t.code}>{t.code} · {t.name}</option>)}
                    </select>
                  </td>
                  <td>
                    <select aria-label="Parameter" value={r.parameter_code} onChange={(e) => set(i, { parameter_code: e.target.value })}>
                      <option value="">Choose…</option>
                      {params(r.test_code).map((p) => <option key={p.code} value={p.code}>{p.name}{p.unit ? ` (${p.unit})` : ''}</option>)}
                    </select>
                  </td>
                  <td><input aria-label="Unit factor" inputMode="decimal" value={r.factor ?? ''} placeholder="1" onChange={(e) => set(i, { factor: e.target.value ? Number(e.target.value) : undefined })} style={{ width: 70 }} /></td>
                  <td><button type="button" className="small ghost" aria-label="Remove row" onClick={() => setRows(rows.filter((_, j) => j !== i))}>✕</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <button type="button" className="small" style={{ marginTop: 8 }} onClick={() => setRows([...rows, { instrument_code: '', test_code: '', parameter_code: '' }])}>Add row</button>
        <p className="small muted">Factor converts the analyzer&apos;s unit to the catalog unit (e.g. 0.1 for g/L to g/dL). Saving asks for your password.</p>
      </div>
      <footer><button onClick={onClose}>Cancel</button><button className="primary" disabled={busy} onClick={save}>Save</button></footer>
    </Dialog>
  );
}
