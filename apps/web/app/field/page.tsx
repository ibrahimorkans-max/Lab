'use client';

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, login, messageOf, NetworkError, setSessionEndedHandler, tokens } from '@/lib/api';
import { FieldVisit, localView, OutboxAction, RunSheet, store } from '@/lib/field-store';
import { ageFrom, money, patientName, sexLabel } from '@/lib/format';

type Net = 'online' | 'offline' | 'uploading';

const STATUS: Record<string, string> = {
  booked: 'To visit', arrived: 'At the patient', completed: 'Done', failed: 'Not collected', cancelled: 'Cancelled', checked_in: 'Checked in', no_show: 'No show',
};

/**
 * APT-003: the phlebotomist's phone. Download the day once, then work with no
 * connection: arrive, scan each tube, take payment, finish. Everything is kept on
 * the phone and uploaded when there is a connection again.
 */
export default function FieldApp() {
  const [ready, setReady] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  const [sheet, setSheet] = useState<RunSheet | null>(null);
  const [actions, setActions] = useState<OutboxAction[]>([]);
  const [net, setNet] = useState<Net>('online');
  const [message, setMessage] = useState<{ kind: 'ok' | 'warn' | 'error'; text: string } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const uploading = useRef(false);

  const refresh = useCallback(async () => {
    setSheet(await store.sheet());
    setActions(await store.actions());
  }, []);

  /** Tokens live in IndexedDB too, so the app reopens signed in even after the browser was closed offline. */
  const keepTokens = useCallback(async () => {
    const t = tokens.get();
    const s = await store.session();
    if (t && s && t.access_token !== s.access_token) await store.saveSession({ ...t, user: s.user });
  }, []);

  useEffect(() => {
    (async () => {
      const s = await store.session();
      if (s && !tokens.get()) tokens.set(s);
      setSignedIn(!!s);
      await refresh();
      setReady(true);
    })();
    setSessionEndedHandler(() => {
      store.signOut().then(() => setSignedIn(false));
      setMessage({ kind: 'warn', text: 'Sign in again to upload. Your work is still on this phone.' });
    });
    if ('serviceWorker' in navigator && window.isSecureContext) {
      navigator.serviceWorker.register('/field-sw.js', { scope: '/field/' })
        .then(() => navigator.serviceWorker.ready)
        // The files of this first visit were loaded before the worker existed: keep them for offline use.
        .then(() => caches.open('lims-field-v1'))
        .then((c) => c.addAll(performance.getEntriesByType('resource').map((e) => e.name).filter((u) => new URL(u).pathname.startsWith('/_next/static/'))))
        .catch(() => {});
    }
  }, [refresh]);

  const upload = useCallback(async (quiet = false) => {
    if (uploading.current) return;
    const pending = (await store.actions()).filter((a) => a.state === 'pending');
    if (!pending.length) return;
    uploading.current = true;
    setNet('uploading');
    try {
      const res = await api<{ results: { id: string; outcome: 'applied' | 'rejected'; detail: string | null; receipt_no?: string }[] }>('/field/sync', {
        body: { actions: pending.map(({ id, appointment_id, type, at, data }) => ({ id, appointment_id, type, at, data })) },
      });
      await store.settle(res.results);
      await keepTokens();
      const rejected = res.results.filter((r) => r.outcome === 'rejected').length;
      setNet('online');
      setMessage(rejected
        ? { kind: 'warn', text: `Uploaded. ${rejected} item${rejected === 1 ? ' was' : 's were'} not accepted; see the visits marked "Needs the branch".` }
        : { kind: 'ok', text: `Uploaded ${res.results.length} item${res.results.length === 1 ? '' : 's'}.` });
    } catch (e) {
      setNet(e instanceof NetworkError ? 'offline' : 'online');
      if (!quiet) setMessage({ kind: e instanceof NetworkError ? 'warn' : 'error', text: e instanceof NetworkError ? 'No connection. Your work is saved on this phone.' : messageOf(e) });
    } finally {
      uploading.current = false;
      await refresh();
    }
  }, [keepTokens, refresh]);

  // Upload whenever the phone comes back online, and every minute while there is work waiting.
  useEffect(() => {
    if (!signedIn) return;
    const on = () => upload(true);
    window.addEventListener('online', on);
    const t = setInterval(on, 60_000);
    return () => {
      window.removeEventListener('online', on);
      clearInterval(t);
    };
  }, [signedIn, upload]);

  const download = async (date: string) => {
    try {
      await upload(true);
      const s = await api<RunSheet>(`/field/run-sheet?date=${date}`);
      await keepTokens();
      const pending = (await store.actions()).filter((a) => a.state === 'pending').length;
      if (pending) throw new Error('Upload your work before downloading again.');
      const old = await store.sheet();
      if (old && old.date !== s.date) await store.clearDay();
      await store.saveSheet({ ...s, baseline_seq: await store.lastSeq() });
      setNet('online');
      setMessage({ kind: 'ok', text: `${s.visits.length} visit${s.visits.length === 1 ? '' : 's'} on this phone. You can work offline now.` });
    } catch (e) {
      setNet(e instanceof NetworkError ? 'offline' : net);
      setMessage({ kind: 'error', text: e instanceof NetworkError ? 'No connection to the branch server. Try again at the branch.' : messageOf(e) });
    }
    await refresh();
  };

  const record = async (visit: FieldVisit, type: OutboxAction['type'], data?: Record<string, unknown>) => {
    await store.add({ appointment_id: visit.id, type, at: new Date().toISOString(), data });
    await refresh();
    upload(true);
  };

  const pending = actions.filter((a) => a.state === 'pending').length;
  const baseline = sheet?.baseline_seq ?? 0;

  if (!ready) return <div className="boot">Loading…</div>;
  if (!signedIn) return <FieldLogin onDone={async (user) => { await store.saveSession({ ...tokens.get()!, user }); setSignedIn(true); setMessage(null); }} />;

  const current = sheet?.visits.find((v) => v.id === open);

  return (
    <div className="field-app">
      <header className="field-head">
        <div>
          <strong>{sheet ? `Home visits · ${new Date(`${sheet.date}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}` : 'Home visits'}</strong>
          <span>{sheet ? `${sheet.collector} · ${sheet.branch_name}` : 'Download your visits at the branch'}</span>
        </div>
        <button className={`conn ${net === 'offline' ? 'offline' : net === 'uploading' ? 'syncing' : 'online'}`} onClick={() => upload()} aria-live="polite">
          <span className="dot" aria-hidden="true" />
          {net === 'uploading' ? 'Uploading…' : pending ? `${pending} to upload` : net === 'offline' ? 'Offline' : 'All uploaded'}
        </button>
      </header>

      {message && <div className={`alert ${message.kind}`} role="status">{message.text}</div>}

      {current ? (
        <VisitView visit={current} sheet={sheet!} actions={actions} baseline={baseline} onBack={() => setOpen(null)} onRecord={(t, d) => record(current, t, d)} />
      ) : (
        <>
          {!sheet?.visits.length ? (
            <div className="field-empty">
              <p>{sheet ? 'No visits are assigned to you for this day.' : 'There are no visits on this phone yet.'}</p>
            </div>
          ) : (
            <ul className="visit-list">
              {sheet.visits.map((v) => {
                const l = localView(v, actions, baseline);
                return (
                  <li key={v.id}>
                    <button onClick={() => setOpen(v.id)} className={`visit-row s-${l.status}`}>
                      <span className="when">{new Date(v.starts_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                      <span className="who">
                        <b>{patientName(v.patient)}</b>
                        <small>{[v.address?.line1, v.address?.area].filter(Boolean).join(', ')}</small>
                      </span>
                      <span className="state">
                        {l.rejected.length ? <em className="badge danger">Needs the branch</em> : <em className={`badge ${l.status === 'completed' ? 'ok' : l.status === 'failed' || l.status === 'cancelled' ? 'warn' : ''}`}>{STATUS[l.status] ?? l.status}</em>}
                        <small>{l.collected.size}/{v.specimens.length} tubes</small>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <DayControls sheet={sheet} onDownload={download} pending={pending} onSignOut={async () => {
            if (pending && !window.confirm('Some work has not been uploaded. Sign out anyway? It stays on this phone.')) return;
            await store.signOut();
            tokens.clear();
            setSignedIn(false);
          }} />
        </>
      )}
    </div>
  );
}

function DayControls({ sheet, onDownload, pending, onSignOut }: { sheet: RunSheet | null; onDownload: (d: string) => void; pending: number; onSignOut: () => void }) {
  const today = new Date();
  const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const [date, setDate] = useState(sheet?.date ?? iso(today));
  return (
    <div className="field-controls">
      <label className="field">
        Day
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
      </label>
      <button className="primary" onClick={() => onDownload(date)} disabled={pending > 0}>{sheet ? 'Download again' : 'Download visits'}</button>
      {pending > 0 && <p className="small muted">Upload your work before downloading again.</p>}
      <button className="ghost small" onClick={onSignOut}>Sign out</button>
    </div>
  );
}

function VisitView({ visit, sheet, actions, baseline, onBack, onRecord }: {
  visit: FieldVisit; sheet: RunSheet; actions: OutboxAction[]; baseline: number; onBack: () => void;
  onRecord: (type: OutboxAction['type'], data?: Record<string, unknown>) => Promise<void>;
}) {
  const l = useMemo(() => localView(visit, actions, baseline), [visit, actions, baseline]);
  const [scan, setScan] = useState<string | null>(null);
  const [paying, setPaying] = useState(false);
  const done = ['completed', 'failed', 'cancelled'].includes(l.status);
  const p = visit.patient;
  const maps = visit.lat !== null && visit.lng !== null ? `https://www.google.com/maps/search/?api=1&query=${visit.lat},${visit.lng}` : null;
  const cur = visit.invoice?.currency ?? sheet.currency;

  return (
    <div className="visit">
      <button className="ghost small" onClick={onBack}>← All visits</button>
      <h1>{patientName(p)}</h1>
      <p className="muted">{sexLabel(p.sex)}, {ageFrom(p.birth_date)} · {p.mrn} · {visit.order_no}</p>
      {visit.status === 'cancelled' && <div className="alert warn">The branch cancelled this visit.</div>}
      {l.rejected.map((a) => <div key={a.id} className="alert error">Not accepted ({a.type}): {a.detail}. Tell the branch.</div>)}

      <section className="card">
        <h3>Where</h3>
        <p>{visit.address?.line1}<br />{[visit.address?.area, visit.address?.city].filter(Boolean).join(', ')}{visit.address?.landmark && <><br /><span className="muted">Landmark: {visit.address.landmark}</span></>}</p>
        <div className="btn-row">
          {p.phone && <a className="btn" href={`tel:${p.phone}`}>Call {p.phone}</a>}
          {maps && <a className="btn" href={maps} target="_blank" rel="noreferrer">Map</a>}
        </div>
        <p className="small muted">Window {new Date(visit.starts_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}–{new Date(visit.ends_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}{visit.notes ? ` · ${visit.notes}` : ''}</p>
      </section>

      {!done && l.status === 'booked' && <button className="primary block" onClick={() => onRecord('arrive')}>I have arrived</button>}

      <section className="card">
        <h3>Tubes</h3>
        <ul className="tubes">
          {visit.specimens.map((s) => (
            <li key={s.id}>
              <span><b className="mono">{s.accession_no}</b><small>{s.container} · {s.tests}</small></span>
              {l.collected.has(s.id) ? <em className="badge ok">Collected</em> : <button disabled={done} onClick={() => setScan(s.id)}>Scan</button>}
            </li>
          ))}
        </ul>
      </section>

      <section className="card">
        <h3>Payment</h3>
        <p>
          {visit.invoice ? <>Total {money(visit.invoice.total_minor, cur)} · <b>{l.balance ? `Due ${money(l.balance, cur)}` : 'Paid'}</b></> : 'No invoice'}
          {l.paidHere > 0 && <span className="muted"> · taken here {money(l.paidHere, cur)}</span>}
        </p>
        {l.balance > 0 && !done && <button onClick={() => setPaying(true)}>Take payment</button>}
      </section>

      {!done && (
        <div className="btn-row stack">
          <button className="primary block" disabled={l.collected.size === 0} onClick={() => onRecord('complete')}>Visit done</button>
          <button className="ghost block" onClick={() => {
            const reason = window.prompt('Why could the sample not be collected?');
            if (reason && reason.trim().length >= 3) onRecord('fail', { reason: reason.trim() });
          }}>Could not collect</button>
        </div>
      )}

      {scan && <ScanDialog specimen={visit.specimens.find((s) => s.id === scan)!} onClose={() => setScan(null)}
        onMatch={async (barcode) => { await onRecord('collect', { specimen_id: scan, barcode }); setScan(null); }} />}
      {paying && <PayDialog due={l.balance} currency={cur} onClose={() => setPaying(false)}
        onPay={async (d) => { await onRecord('pay', d); setPaying(false); }} />}
    </div>
  );
}

/**
 * SPC-004 in the field: the tube's barcode must match the tube expected for this
 * patient. A Bluetooth scanner types into the box; the camera is used where the
 * browser can read barcodes.
 */
function ScanDialog({ specimen, onClose, onMatch }: { specimen: { accession_no: string; container: string }; onClose: () => void; onMatch: (b: string) => void }) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [camera, setCamera] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const canDetect = typeof window !== 'undefined' && 'BarcodeDetector' in window && !!navigator.mediaDevices;

  const check = useCallback((raw: string) => {
    const b = raw.trim().toUpperCase();
    if (!b) return;
    if (b !== specimen.accession_no) {
      setError(`This tube is ${b}. Expected ${specimen.accession_no}. Check the patient and the label.`);
      return;
    }
    onMatch(b);
  }, [specimen.accession_no, onMatch]);

  useEffect(() => {
    if (!camera || !video.current) return;
    let stream: MediaStream | null = null;
    let stop = false;
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        video.current!.srcObject = stream;
        await video.current!.play();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const detector = new (window as any).BarcodeDetector({ formats: ['code_128', 'code_39', 'qr_code'] });
        while (!stop) {
          const found = await detector.detect(video.current!).catch(() => []);
          if (found[0]?.rawValue) {
            check(found[0].rawValue);
            break;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
      } catch {
        setError('The camera could not be opened. Type the barcode or use the scanner.');
        setCamera(false);
      }
    })();
    return () => {
      stop = true;
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [camera, check]);

  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label="Scan tube">
      <div className="dialog">
        <header><h2>Scan the {specimen.container} tube</h2></header>
        <form className="body" onSubmit={(e: FormEvent) => { e.preventDefault(); check(value); }}>
          {camera && <video ref={video} playsInline muted style={{ width: '100%', borderRadius: 6, background: '#000' }} />}
          <label className="field">
            Barcode
            <input autoFocus inputMode="text" autoCapitalize="characters" value={value} onChange={(e) => { setValue(e.target.value); setError(null); }} />
          </label>
          {error && <div className="alert error" role="alert">{error}</div>}
          <div className="btn-row">
            {canDetect && !camera && <button type="button" onClick={() => setCamera(true)}>Use camera</button>}
            <button type="button" className="ghost" onClick={onClose}>Cancel</button>
            <button className="primary">Confirm</button>
          </div>
        </form>
      </div>
    </div>
  );
}

function PayDialog({ due, currency, onClose, onPay }: { due: number; currency: string; onClose: () => void; onPay: (d: Record<string, unknown>) => void }) {
  const [amount, setAmount] = useState((due / 100).toFixed(2));
  const [method, setMethod] = useState('cash');
  const [reference, setReference] = useState('');
  const minor = Math.round(Number(amount) * 100);
  const invalid = !Number.isFinite(minor) || minor <= 0 || minor > due || (method !== 'cash' && !reference.trim());
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label="Take payment">
      <div className="dialog">
        <header><h2>Take payment</h2></header>
        <form className="body" onSubmit={(e: FormEvent) => { e.preventDefault(); if (!invalid) onPay({ method, amount_minor: minor, ...(reference.trim() ? { reference: reference.trim() } : {}) }); }}>
          <p>Due {money(due, currency)}</p>
          <label className="field">Amount<input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
          <label className="field">
            Method
            <select value={method} onChange={(e) => setMethod(e.target.value)}>
              <option value="cash">Cash</option>
              <option value="card">Card (portable terminal)</option>
              <option value="wallet">Mobile wallet</option>
            </select>
          </label>
          {method !== 'cash' && <label className="field">Slip or transaction number<input value={reference} onChange={(e) => setReference(e.target.value)} /></label>}
          <p className="small muted">The receipt number is given when this is uploaded.</p>
          <div className="btn-row">
            <button type="button" className="ghost" onClick={onClose}>Cancel</button>
            <button className="primary" disabled={invalid}>Record payment</button>
          </div>
        </form>
      </div>
    </div>
  );
}

function FieldLogin({ onDone }: { onDone: (user: string) => void }) {
  const [tenant, setTenant] = useState(() => {
    try {
      return localStorage.getItem('lims.tenant') ?? '';
    } catch {
      return '';
    }
  });
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(tenant.trim(), username.trim(), password);
      try {
        localStorage.setItem('lims.tenant', tenant.trim());
      } catch {
        /* ignore */
      }
      onDone(username.trim());
    } catch (err) {
      setError(err instanceof NetworkError ? 'Connect to the branch network to sign in.' : err instanceof ApiError ? err.message : messageOf(err));
    } finally {
      setBusy(false);
      setPassword('');
    }
  };
  return (
    <div className="field-app">
      <form className="card field-login" onSubmit={submit}>
        <h1>Home visits</h1>
        <p className="muted">Sign in at the branch. After that the app works without a connection.</p>
        <label className="field">Lab<input value={tenant} onChange={(e) => setTenant(e.target.value)} required autoCapitalize="none" /></label>
        <label className="field">Username<input value={username} onChange={(e) => setUsername(e.target.value)} required autoCapitalize="none" autoComplete="username" /></label>
        <label className="field">Password<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" /></label>
        {error && <div className="alert error" role="alert">{error}</div>}
        <button className="primary block" disabled={busy}>Sign in</button>
      </form>
    </div>
  );
}
