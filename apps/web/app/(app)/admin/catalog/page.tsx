'use client';

import { useEffect, useState } from 'react';
import { Alert, Dialog, Loading, useAction, useLoad } from '@/components/ui';
import { api } from '@/lib/api';
import { money } from '@/lib/format';
import { useSession } from '@/lib/session';

interface Interval { sex?: 'M' | 'F'; age_min_days?: number; age_max_days?: number; pregnant?: boolean; low?: number; high?: number; crit_low?: number; crit_high?: number; note?: string }
interface Parameter {
  code: string; name: string; type: 'numeric' | 'text' | 'coded' | 'calculated'; unit?: string; decimals?: number; formula?: string; valid_when?: string;
  coded_values?: string[]; normal_values?: string[]; abs_low?: number; abs_high?: number; delta?: { abs?: number; pct?: number; window_days: number }; intervals: Interval[];
}
interface Test {
  code: string; name: string; department: string; subcategory?: string; specimen_type: string; container: string; method?: string; tat_minutes: number; stat_tat_minutes?: number;
  approval: 'technical' | 'medical'; status: 'active' | 'inactive' | 'unavailable'; instructions?: string; tax_bp?: number; parameters: Parameter[];
}
interface Price { kind: 'test' | 'profile'; code: string; amount_minor: number; branch_code?: string; effective_from?: string; effective_to?: string }
interface Doc { currency: string; departments: { code: string; name: string }[]; tests: Test[]; profiles: { code: string; name: string; tests: string[] }[]; prices: Price[] }
interface Draft { doc: Doc; version: number; updated_at: string; errors: string[] }

const num = (v: string) => (v.trim() === '' ? undefined : Number(v));
const str = (v: string) => (v.trim() === '' ? undefined : v);
const YEAR = 365.25;

/** CAT-001..008: the test catalog. Edit a draft, then publish it as a new version; orders keep the version they were made with. */
export default function CatalogPage() {
  const { me, can } = useSession();
  const cloud = me.mode === 'cloud';
  if (!cloud || !can('catalog:manage')) return <ReadOnly />;
  return <Editor />;
}

function ReadOnly() {
  const c = useLoad(() => api<Doc & { number: number; published_at: string }>('/catalog'), []);
  if (!c.data) return c.error ? <Alert>{c.error}</Alert> : <Loading />;
  return (
    <>
      <div className="page-head"><div><h1>Test catalog</h1><p>Version {c.data.number}, published {new Date(c.data.published_at).toLocaleDateString()}. The catalog is edited in the cloud.</p></div></div>
      <TestTable doc={c.data} />
    </>
  );
}

function TestTable({ doc, onEdit, onRemove }: { doc: Doc; onEdit?: (i: number) => void; onRemove?: (i: number) => void }) {
  const [q, setQ] = useState('');
  const price = (code: string) => doc.prices.find((p) => p.kind === 'test' && p.code === code && !p.branch_code)?.amount_minor;
  return (
    <div className="card flush">
      <div className="card-head"><h2>Tests</h2><input placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search tests" /></div>
      <table className="data">
        <thead><tr><th>Code</th><th>Name</th><th>Category</th><th>Sample</th><th>Release</th><th className="num">Price</th><th>Status</th><th /></tr></thead>
        <tbody>
          {doc.tests.map((t, i) => ({ t, i })).filter(({ t }) => !q || `${t.code} ${t.name}`.toLowerCase().includes(q.toLowerCase())).map(({ t, i }) => (
            <tr key={`${t.code}-${i}`}>
              <td className="mono">{t.code}</td><td>{t.name}<div className="small muted">{t.parameters.length} parameter{t.parameters.length === 1 ? '' : 's'}</div></td>
              <td className="small">{doc.departments.find((d) => d.code === t.department)?.name ?? t.department}{t.subcategory && <div className="muted">{t.subcategory}</div>}</td>
              <td className="small">{t.container} · {t.specimen_type}</td>
              <td className="small">{t.approval === 'technical' ? 'On verification' : 'Pathologist'}</td>
              <td className="num">{price(t.code) !== undefined ? money(price(t.code)!, doc.currency) : '—'}</td>
              <td><span className={`badge ${t.status === 'active' ? 'ok' : ''}`}>{t.status}</span></td>
              <td className="right nowrap">{onEdit && <button className="small" onClick={() => onEdit(i)}>Edit</button>}{onRemove && <button className="small ghost" onClick={() => onRemove(i)}>Remove</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Editor() {
  const draft = useLoad(() => api<Draft>('/catalog/draft'), []);
  const [doc, setDoc] = useState<Doc | null>(null);
  const [version, setVersion] = useState(0);
  const [errors, setErrors] = useState<string[]>([]);
  const [dirty, setDirty] = useState(false);
  const [tab, setTab] = useState<'tests' | 'panels' | 'prices' | 'departments' | 'import' | 'json'>('tests');
  const [editing, setEditing] = useState<number | 'new' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const action = useAction();

  useEffect(() => {
    if (!draft.data) return;
    setDoc(draft.data.doc);
    setVersion(draft.data.version);
    setErrors(draft.data.errors);
  }, [draft.data]);

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (dirty) e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  if (!doc) return draft.error ? <Alert>{draft.error}</Alert> : <Loading />;
  const change = (d: Doc) => { setDoc(d); setDirty(true); setNotice(null); };
  const save = async () => {
    const r = await action.run(() => api<{ version: number; errors: string[] }>('/catalog/draft', { method: 'PUT', body: doc, headers: { 'If-Match': `"${version}"` } }));
    if (r) { setVersion(r.version); setErrors(r.errors); setDirty(false); setNotice(r.errors.length ? null : 'Draft saved. It has no errors and can be published.'); }
  };
  const publish = async () => {
    const notes = window.prompt('What changed in this version? (kept with the catalog history)');
    if (!notes || notes.trim().length < 3) return;
    const r = await action.run(() => api<{ number: number }>('/catalog/publish', { body: { notes: notes.trim() } }));
    if (r) setNotice(`Published as version ${r.number}. New orders use it; branch servers receive it with the next sync.`);
  };
  const publishNow = async () => {
    const r = await action.run(() => api<{ number: number }>('/catalog/publish', { body: { notes: 'Imported from a spreadsheet' } }));
    if (r) setNotice(`Imported and published as version ${r.number}. New orders use it; branch servers receive it with the next sync.`);
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Test catalog</h1>
          <p>Edit the draft, save it, then publish. Existing orders keep the version they were priced and interpreted with.</p>
        </div>
        <div className="btn-row">
          {dirty && <span className="badge warn">Unsaved changes</span>}
          <button onClick={save} disabled={action.busy || !dirty}>Save draft</button>
          <button className="primary" onClick={publish} disabled={action.busy || dirty || errors.length > 0} title={errors.length ? 'Fix the errors first' : dirty ? 'Save first' : undefined}>Publish</button>
        </div>
      </div>
      <Alert>{action.error}</Alert>
      <Alert kind="ok">{notice}</Alert>
      {errors.length > 0 && (
        <div className="alert warn"><b>{errors.length} problem{errors.length === 1 ? '' : 's'} to fix before publishing:</b><ul>{errors.slice(0, 12).map((e, i) => <li key={i}>{e}</li>)}</ul>{errors.length > 12 && <span>and {errors.length - 12} more</span>}</div>
      )}
      <div className="tabs" role="tablist">
        {(['tests', 'import', 'panels', 'prices', 'departments', 'json'] as const).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
            {{ tests: `Tests (${doc.tests.length})`, import: 'Import from Excel / CSV', panels: `Panels (${doc.profiles.length})`, prices: 'Prices', departments: 'Categories', json: 'JSON' }[t]}
          </button>
        ))}
      </div>
      {tab === 'tests' && (
        <>
          <button style={{ marginBottom: 10 }} onClick={() => setEditing('new')}>Add test</button>
          <TestTable doc={doc} onEdit={setEditing} onRemove={(i) => window.confirm(`Remove ${doc.tests[i].name}? Prefer making it inactive if it was ever ordered.`) && change({ ...doc, tests: doc.tests.filter((_, j) => j !== i) })} />
        </>
      )}
      {tab === 'panels' && <Panels doc={doc} onChange={change} />}
      {tab === 'prices' && <Prices doc={doc} onChange={change} />}
      {tab === 'departments' && <Departments doc={doc} onChange={change} />}
      {tab === 'json' && <JsonTab doc={doc} onChange={change} />}
      {tab === 'import' && <ImportTab dirty={dirty} draftVersion={version} onImported={async (publish) => {
        const fresh = await draft.reload();
        void fresh;
        if (publish) await publishNow();
      }} />}
      {editing !== null && (
        <TestDialog doc={doc} test={editing === 'new' ? null : doc.tests[editing]} onClose={() => setEditing(null)}
          onSave={(t) => { change({ ...doc, tests: editing === 'new' ? [...doc.tests, t] : doc.tests.map((x, j) => (j === editing ? t : x)) }); setEditing(null); }} />
      )}
    </>
  );
}

const blankTest = (doc: Doc): Test => ({
  code: '', name: '', department: doc.departments[0]?.code ?? '', specimen_type: 'Serum', container: 'SST', tat_minutes: 240, approval: 'medical', status: 'active',
  parameters: [{ code: '', name: '', type: 'numeric', unit: '', decimals: 1, intervals: [{}] }],
});

function TestDialog({ doc, test, onClose, onSave }: { doc: Doc; test: Test | null; onClose: () => void; onSave: (t: Test) => void }) {
  const [t, setT] = useState<Test>(() => structuredClone(test ?? blankTest(doc)));
  const [open, setOpen] = useState(0);
  const set = (patch: Partial<Test>) => setT({ ...t, ...patch });
  const setP = (i: number, patch: Partial<Parameter>) => set({ parameters: t.parameters.map((p, j) => (j === i ? { ...p, ...patch } : p)) });
  const setI = (pi: number, ii: number, patch: Partial<Interval>) => setP(pi, { intervals: t.parameters[pi].intervals.map((x, j) => (j === ii ? clean({ ...x, ...patch }) : x)) });
  const clean = (o: Interval) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== '')) as Interval;
  return (
    <Dialog title={test ? `${test.code} · ${test.name}` : 'New test'} onClose={onClose} wide>
      <div className="body">
        <div className="form-grid">
          <label className="field">Code<input value={t.code} onChange={(e) => set({ code: e.target.value.toUpperCase() })} /></label>
          <label className="field">Name<input value={t.name} onChange={(e) => set({ name: e.target.value })} /></label>
          <label className="field">Category<select value={t.department} onChange={(e) => set({ department: e.target.value })}>{doc.departments.map((d) => <option key={d.code} value={d.code}>{d.name}</option>)}</select></label>
          <label className="field">Subcategory<input value={t.subcategory ?? ''} onChange={(e) => set({ subcategory: str(e.target.value) })} placeholder="e.g. Liver function" /></label>
          <label className="field">Status<select value={t.status} onChange={(e) => set({ status: e.target.value as Test['status'] })}><option value="active">Active</option><option value="unavailable">Temporarily unavailable</option><option value="inactive">Inactive</option></select></label>
          <label className="field">Sample type<input value={t.specimen_type} onChange={(e) => set({ specimen_type: e.target.value })} /></label>
          <label className="field">Container<input value={t.container} onChange={(e) => set({ container: e.target.value })} /></label>
          <label className="field">Method<input value={t.method ?? ''} onChange={(e) => set({ method: str(e.target.value) })} /></label>
          <label className="field">Released by<select value={t.approval} onChange={(e) => set({ approval: e.target.value as Test['approval'] })}><option value="medical">Pathologist authorization</option><option value="technical">Technical verification</option></select></label>
          <label className="field">Turnaround (minutes)<input inputMode="numeric" value={t.tat_minutes} onChange={(e) => set({ tat_minutes: Number(e.target.value) || 0 })} /></label>
          <label className="field">STAT turnaround (minutes)<input inputMode="numeric" value={t.stat_tat_minutes ?? ''} onChange={(e) => set({ stat_tat_minutes: num(e.target.value) })} /></label>
          <label className="field">Tax (basis points)<input inputMode="numeric" value={t.tax_bp ?? ''} onChange={(e) => set({ tax_bp: num(e.target.value) })} placeholder="0 = exempt" /></label>
          <label className="field wide">Patient preparation<input value={t.instructions ?? ''} onChange={(e) => set({ instructions: str(e.target.value) })} placeholder="e.g. Fast for 8 to 12 hours." /></label>
        </div>

        <h3 style={{ marginTop: 16 }}>Parameters</h3>
        {t.parameters.map((p, pi) => (
          <div key={pi} className="param-box">
            <div className="param-head" onClick={() => setOpen(open === pi ? -1 : pi)}>
              <b>{open === pi ? '▾' : '▸'} {p.code || 'New'} · {p.name || 'unnamed'}</b>
              <span className="small muted">{p.type}{p.unit ? ` · ${p.unit}` : ''} · {p.intervals.length} interval{p.intervals.length === 1 ? '' : 's'}</span>
              <button type="button" className="small ghost" onClick={(e) => { e.stopPropagation(); set({ parameters: t.parameters.filter((_, j) => j !== pi) }); }}>Remove</button>
            </div>
            {open === pi && (
              <>
                <div className="form-grid">
                  <label className="field">Code<input value={p.code} onChange={(e) => setP(pi, { code: e.target.value.toUpperCase() })} /></label>
                  <label className="field">Name<input value={p.name} onChange={(e) => setP(pi, { name: e.target.value })} /></label>
                  <label className="field">Type<select value={p.type} onChange={(e) => setP(pi, { type: e.target.value as Parameter['type'] })}><option value="numeric">Number</option><option value="text">Text</option><option value="coded">Choice</option><option value="calculated">Calculated</option></select></label>
                  <label className="field">Unit<input value={p.unit ?? ''} onChange={(e) => setP(pi, { unit: str(e.target.value) })} /></label>
                  <label className="field">Decimals<input inputMode="numeric" value={p.decimals ?? ''} onChange={(e) => setP(pi, { decimals: num(e.target.value) })} /></label>
                  {p.type === 'calculated' && <label className="field wide">Formula<input value={p.formula ?? ''} onChange={(e) => setP(pi, { formula: str(e.target.value) })} placeholder="TC - HDL - TG / 5" /></label>}
                  {p.type === 'calculated' && <label className="field wide">Only when<input value={p.valid_when ?? ''} onChange={(e) => setP(pi, { valid_when: str(e.target.value) })} placeholder="TG <= 400" /></label>}
                  {p.type === 'coded' && <label className="field wide">Choices<input value={(p.coded_values ?? []).join(', ')} onChange={(e) => setP(pi, { coded_values: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })} /></label>}
                  {p.type === 'coded' && <label className="field wide">Normal choices<input value={(p.normal_values ?? []).join(', ')} onChange={(e) => setP(pi, { normal_values: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })} /></label>}
                  {p.type === 'numeric' && <label className="field">Impossible below<input inputMode="decimal" value={p.abs_low ?? ''} onChange={(e) => setP(pi, { abs_low: num(e.target.value) })} /></label>}
                  {p.type === 'numeric' && <label className="field">Impossible above<input inputMode="decimal" value={p.abs_high ?? ''} onChange={(e) => setP(pi, { abs_high: num(e.target.value) })} /></label>}
                  {p.type === 'numeric' && <label className="field">Delta check: change over (%)<input inputMode="decimal" value={p.delta?.pct ?? ''} onChange={(e) => setP(pi, { delta: num(e.target.value) === undefined && p.delta?.abs === undefined ? undefined : { ...p.delta, window_days: p.delta?.window_days ?? 30, pct: num(e.target.value) } })} /></label>}
                </div>
                {(p.type === 'numeric' || p.type === 'calculated') && (
                  <div className="interval-wrap"><table className="data compact interval-table">
                    <thead><tr><th>Sex</th><th>Age from (y)</th><th>to (y)</th><th>Pregnant</th><th>Low</th><th>High</th><th>Critical low</th><th>Critical high</th><th /></tr></thead>
                    <tbody>
                      {p.intervals.map((iv, ii) => (
                        <tr key={ii}>
                          <td><select aria-label="Sex" value={iv.sex ?? ''} onChange={(e) => setI(pi, ii, { sex: (e.target.value || undefined) as Interval['sex'] })}><option value="">Any</option><option value="M">M</option><option value="F">F</option></select></td>
                          <td><input aria-label="Age from" inputMode="decimal" value={iv.age_min_days === undefined ? '' : +(iv.age_min_days / YEAR).toFixed(2)} onChange={(e) => setI(pi, ii, { age_min_days: num(e.target.value) === undefined ? undefined : Math.round(Number(e.target.value) * YEAR) })} /></td>
                          <td><input aria-label="Age to" inputMode="decimal" value={iv.age_max_days === undefined ? '' : +(iv.age_max_days / YEAR).toFixed(2)} onChange={(e) => setI(pi, ii, { age_max_days: num(e.target.value) === undefined ? undefined : Math.round(Number(e.target.value) * YEAR) })} /></td>
                          <td><input aria-label="Pregnant" type="checkbox" checked={!!iv.pregnant} onChange={(e) => setI(pi, ii, { pregnant: e.target.checked || undefined })} /></td>
                          {(['low', 'high', 'crit_low', 'crit_high'] as const).map((k) => (
                            <td key={k}><input aria-label={k} inputMode="decimal" value={iv[k] ?? ''} onChange={(e) => setI(pi, ii, { [k]: num(e.target.value) })} /></td>
                          ))}
                          <td><button type="button" className="small ghost" aria-label="Remove interval" onClick={() => setP(pi, { intervals: p.intervals.filter((_, j) => j !== ii) })}>✕</button></td>
                        </tr>
                      ))}
                    </tbody>
                  </table></div>
                )}
                {(p.type === 'numeric' || p.type === 'calculated') && <button type="button" className="small" onClick={() => setP(pi, { intervals: [...p.intervals, {}] })}>Add interval</button>}
              </>
            )}
          </div>
        ))}
        <button type="button" className="small" onClick={() => { set({ parameters: [...t.parameters, { code: '', name: '', type: 'numeric', intervals: [{}] }] }); setOpen(t.parameters.length); }}>Add parameter</button>
        <p className="small muted">The most specific matching interval is used. Leave ages empty for all ages. Changes take effect only when the catalog is published.</p>
      </div>
      <footer><button onClick={onClose}>Cancel</button><button className="primary" onClick={() => onSave(t)} disabled={!t.code || !t.name}>Keep changes</button></footer>
    </Dialog>
  );
}

function Panels({ doc, onChange }: { doc: Doc; onChange: (d: Doc) => void }) {
  const set = (i: number, patch: Partial<Doc['profiles'][number]>) => onChange({ ...doc, profiles: doc.profiles.map((p, j) => (j === i ? { ...p, ...patch } : p)) });
  return (
    <div className="card">
      {doc.profiles.map((p, i) => (
        <div key={i} className="panel-row">
          <input aria-label="Panel code" value={p.code} onChange={(e) => set(i, { code: e.target.value.toUpperCase() })} style={{ width: 110 }} />
          <input aria-label="Panel name" value={p.name} onChange={(e) => set(i, { name: e.target.value })} style={{ width: 220 }} />
          <div className="panel-tests">
            {doc.tests.map((t) => (
              <label key={t.code} className="check"><input type="checkbox" checked={p.tests.includes(t.code)} onChange={(e) => set(i, { tests: e.target.checked ? [...p.tests, t.code] : p.tests.filter((x) => x !== t.code) })} />{t.code}</label>
            ))}
          </div>
          <button className="small ghost" onClick={() => onChange({ ...doc, profiles: doc.profiles.filter((_, j) => j !== i) })}>Remove</button>
        </div>
      ))}
      <button className="small" onClick={() => onChange({ ...doc, profiles: [...doc.profiles, { code: '', name: '', tests: [] }] })}>Add panel</button>
    </div>
  );
}

function Prices({ doc, onChange }: { doc: Doc; onChange: (d: Doc) => void }) {
  const set = (i: number, patch: Partial<Price>) => onChange({ ...doc, prices: doc.prices.map((p, j) => (j === i ? { ...p, ...patch } : p)) });
  const codes = (kind: Price['kind']) => (kind === 'test' ? doc.tests : doc.profiles).map((x) => x.code);
  return (
    <div className="card flush">
      <table className="data">
        <thead><tr><th>For</th><th>Code</th><th>Price ({doc.currency})</th><th>Branch</th><th>From</th><th>Until</th><th /></tr></thead>
        <tbody>
          {doc.prices.map((p, i) => (
            <tr key={i}>
              <td><select aria-label="Kind" value={p.kind} onChange={(e) => set(i, { kind: e.target.value as Price['kind'] })}><option value="test">Test</option><option value="profile">Panel</option></select></td>
              <td><select aria-label="Code" value={p.code} onChange={(e) => set(i, { code: e.target.value })}><option value="">Choose…</option>{codes(p.kind).map((c) => <option key={c}>{c}</option>)}</select></td>
              <td><input aria-label="Price" inputMode="decimal" value={p.amount_minor / 100} onChange={(e) => set(i, { amount_minor: Math.round(Number(e.target.value) * 100) || 0 })} style={{ width: 100 }} /></td>
              <td><input aria-label="Branch code" value={p.branch_code ?? ''} placeholder="All" onChange={(e) => set(i, { branch_code: str(e.target.value.toUpperCase()) })} style={{ width: 70 }} /></td>
              <td><input aria-label="From" type="date" value={p.effective_from ?? ''} onChange={(e) => set(i, { effective_from: str(e.target.value) })} /></td>
              <td><input aria-label="Until" type="date" value={p.effective_to ?? ''} onChange={(e) => set(i, { effective_to: str(e.target.value) })} /></td>
              <td><button className="small ghost" onClick={() => onChange({ ...doc, prices: doc.prices.filter((_, j) => j !== i) })}>✕</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div style={{ padding: 12 }}><button className="small" onClick={() => onChange({ ...doc, prices: [...doc.prices, { kind: 'test', code: '', amount_minor: 0 }] })}>Add price</button>
        <span className="small muted" style={{ marginLeft: 10 }}>A price with a branch overrides the general one for that branch.</span></div>
    </div>
  );
}

function Departments({ doc, onChange }: { doc: Doc; onChange: (d: Doc) => void }) {
  return (
    <div className="card">
      {doc.departments.map((d, i) => (
        <div key={i} className="btn-row" style={{ marginBottom: 6 }}>
          <input aria-label="Department code" value={d.code} onChange={(e) => onChange({ ...doc, departments: doc.departments.map((x, j) => (j === i ? { ...x, code: e.target.value.toUpperCase() } : x)) })} style={{ width: 100 }} />
          <input aria-label="Department name" value={d.name} onChange={(e) => onChange({ ...doc, departments: doc.departments.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
          <button className="small ghost" onClick={() => onChange({ ...doc, departments: doc.departments.filter((_, j) => j !== i) })}>Remove</button>
        </div>
      ))}
      <button className="small" onClick={() => onChange({ ...doc, departments: [...doc.departments, { code: '', name: '' }] })}>Add department</button>
    </div>
  );
}

function JsonTab({ doc, onChange }: { doc: Doc; onChange: (d: Doc) => void }) {
  const [text, setText] = useState(() => JSON.stringify(doc, null, 2));
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="card">
      <p className="small muted">The whole catalog as JSON, for bulk changes. Apply, then save the draft; the server checks it.</p>
      <textarea className="mono json-edit" rows={24} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
      {error && <div className="alert error">{error}</div>}
      <button onClick={() => { try { onChange(JSON.parse(text)); setError(null); } catch (e) { setError(`Not valid JSON: ${(e as Error).message}`); } }}>Apply</button>
    </div>
  );
}

interface ImportReport {
  mode: string; saved: boolean; draft_version: number; problem_count: number;
  summary: { categories: number; subcategories: number; tests: number; parameters: number; intervals: number; panels: number; prices: number; new_tests: number; replaced_tests: number };
  problems: { sheet: string; row: number; message: string }[];
  catalog_errors: string[];
}

/** CAT-009: the whole catalog from a spreadsheet. Check first; import only a file without problems. */
function ImportTab({ dirty, draftVersion, onImported }: { dirty: boolean; draftVersion: number; onImported: (publish: boolean) => Promise<void> }) {
  const [file, setFile] = useState<{ name: string; base64: string } | null>(null);
  const [mode, setMode] = useState<'merge' | 'replace'>('merge');
  const [report, setReport] = useState<ImportReport | null>(null);
  const { busy, error, run } = useAction();
  const download = async (source: string, format: string) => {
    const res = await run(() => api<Response>(`/catalog/export?source=${source}&format=${format}`, { raw: true }));
    if (!res) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await res.blob());
    a.download = `${source === 'starter' ? 'starter-catalog' : `test-catalog-${source}`}.${format}`;
    a.click();
  };
  const pick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    setReport(null);
    if (!f) return setFile(null);
    const reader = new FileReader();
    reader.onload = () => setFile({ name: f.name, base64: String(reader.result).split(',')[1] });
    reader.readAsDataURL(f);
  };
  const send = (dryRun: boolean) => run(() => api<ImportReport>('/catalog/import', {
    body: { filename: file!.name, base64: file!.base64, mode, dry_run: dryRun }, ...(dryRun ? {} : { headers: { 'If-Match': `"${draftVersion}"` } }),
  }));
  const check = async () => { const r = await send(true); if (r) setReport(r); };
  const importIt = async (publish: boolean) => {
    if (dirty && !window.confirm('The draft has unsaved changes on this page; the import replaces them. Continue?')) return;
    if (mode === 'replace' && !window.confirm('Replace the whole catalog with the file? Tests not in the file are removed from the draft.')) return;
    const r = await send(false);
    if (r) { setReport(r); await onImported(publish); }
  };
  const clean = report && !report.problem_count && !report.catalog_errors.length;
  return (
    <div className="grid-2">
      <div className="card">
        <h2>1. Get a spreadsheet</h2>
        <p className="small muted">One row per reference interval; rows with the same test code belong to one test. Category is the main group (e.g. Clinical Chemistry), subcategory the group inside it (e.g. Liver function). Each column header has a note explaining it.</p>
        <div className="btn-row stack">
          <button onClick={() => download('starter', 'xlsx')} disabled={busy}>Starter catalog: 87 common tests in 6 categories (Excel)</button>
          <button onClick={() => download('draft', 'xlsx')} disabled={busy}>This catalog as Excel, to edit</button>
          <button className="ghost" onClick={() => download('draft', 'csv')} disabled={busy}>This catalog as CSV</button>
        </div>
        <p className="small muted">The starter reference intervals are typical adult values: check them against your methods before use, and set your prices.</p>
      </div>
      <div className="card">
        <h2>2. Import it</h2>
        <Alert>{error}</Alert>
        <label className="field">File (.xlsx or .csv)<input type="file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={pick} /></label>
        <div className="btn-row" style={{ margin: '10px 0' }}>
          <label className="check"><input type="radio" checked={mode === 'merge'} onChange={() => setMode('merge')} />Add and update (keep tests not in the file)</label>
          <label className="check"><input type="radio" checked={mode === 'replace'} onChange={() => setMode('replace')} />Replace the whole catalog</label>
        </div>
        <div className="btn-row">
          <button onClick={check} disabled={!file || busy}>Check the file</button>
          <button className="primary" disabled={!clean || busy} onClick={() => importIt(false)}>Import into draft</button>
          <button className="primary" disabled={!clean || busy} onClick={() => importIt(true)}>Import and publish</button>
        </div>
        {report && (
          <div style={{ marginTop: 12 }}>
            {report.saved ? <Alert kind="ok">Imported into the draft.</Alert> : clean ? <Alert kind="ok">The file is ready to import.</Alert> : <Alert kind="warn">Fix these in the file, then check it again. Nothing was imported.</Alert>}
            <table className="data compact">
              <tbody>
                <tr><td>Categories / subcategories</td><td className="num">{report.summary.categories} / {report.summary.subcategories}</td></tr>
                <tr><td>Tests after import</td><td className="num">{report.summary.tests} ({report.summary.new_tests} new, {report.summary.replaced_tests} updated)</td></tr>
                <tr><td>Parameters / reference intervals</td><td className="num">{report.summary.parameters} / {report.summary.intervals}</td></tr>
                <tr><td>Panels / prices</td><td className="num">{report.summary.panels} / {report.summary.prices}</td></tr>
              </tbody>
            </table>
            {report.problems.length > 0 && <><h3 style={{ marginTop: 10 }}>Rows</h3><ul className="small">{report.problems.map((p, i) => <li key={i}>{p.sheet} row {p.row}: {p.message}</li>)}</ul></>}
            {report.catalog_errors.length > 0 && <><h3 style={{ marginTop: 10 }}>Catalog rules</h3><ul className="small">{report.catalog_errors.map((e, i) => <li key={i}>{e}</li>)}</ul></>}
          </div>
        )}
      </div>
    </div>
  );
}
