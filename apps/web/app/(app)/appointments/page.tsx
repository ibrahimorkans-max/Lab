'use client';

import Link from 'next/link';
import { FormEvent, useEffect, useState } from 'react';
import { Alert, Dialog, Empty, Loading, useAction, useLoad } from '@/components/ui';
import { api } from '@/lib/api';
import { money, patientName, shortTime } from '@/lib/format';
import { useSession } from '@/lib/session';

interface Appointment {
  id: string;
  kind: 'branch' | 'home';
  status: string;
  status_reason: string | null;
  starts_at: string;
  ends_at: string;
  tests: string[];
  notes: string | null;
  address: { line1: string; area?: string; city: string; landmark?: string } | null;
  charge_minor: number | null;
  assigned_to: string | null;
  assigned_name: string | null;
  order_id: string | null;
  order_no: string | null;
  patient: { id: string; mrn: string; given_name: string; family_name: string | null; phone: string | null };
  invoice?: { currency: string; balance_minor: number; total_minor: number };
  specimens?: { id: string; accession_no: string; status: string }[];
  events: { id: string; action: string; at: string; outcome: string; detail: string | null; by_name: string | null; client_action_id: string | null }[];
}
interface Rule { kind: 'branch' | 'home'; weekdays: number[]; start: string; end: string; slot_minutes: number; capacity: number }
interface Slot { starts_at: string; ends_at: string; capacity: number; booked: number; free: number }

const STATUS: Record<string, [string, string]> = {
  booked: ['Booked', 'info'], checked_in: ['Checked in', 'primary'], arrived: ['At the patient', 'primary'], completed: ['Done', 'ok'],
  failed: ['Not collected', 'warn'], cancelled: ['Cancelled', ''], no_show: ['No show', 'warn'],
};
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const hhmm = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** APT-001/002: the branch's bookings for a day, and home collections with their phlebotomist. */
export default function AppointmentsPage() {
  const { can } = useSession();
  const [date, setDate] = useState(localDate());
  const [kind, setKind] = useState('');
  const list = useLoad(() => api<{ items: Appointment[] }>(`/appointments?date=${date}${kind ? `&kind=${kind}` : ''}`), [date, kind]);
  const [booking, setBooking] = useState(false);
  const [schedule, setSchedule] = useState(false);
  const [viewing, setViewing] = useState<Appointment | null>(null);
  const action = useAction();
  const manage = can('appointment:manage');

  const act = async (a: Appointment, path: string, body: unknown = {}) => {
    if (await action.run(() => api(`/appointments/${a.id}/${path}`, { body }))) list.reload();
  };
  const cancel = (a: Appointment) => {
    const reason = window.prompt(`Cancel ${patientName(a.patient)}'s appointment? Reason:`);
    if (reason && reason.trim().length >= 3) act(a, 'cancel', { reason: reason.trim() });
  };
  const items = list.data?.items ?? [];
  const problems = items.filter((a) => a.events.some((e) => e.outcome === 'rejected'));

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Appointments</h1>
          <p>Bookings at the branch and home collections. A home booking creates its order and invoice, so tubes can be labelled before the visit.</p>
        </div>
        <div className="btn-row">
          {manage && <button onClick={() => setSchedule(true)}>Opening hours…</button>}
          {manage && <button className="primary" onClick={() => setBooking(true)}>Book</button>}
        </div>
      </div>
      <div className="btn-row" style={{ marginBottom: 12 }}>
        <label className="field">Day<input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
        <label className="field">Show<select value={kind} onChange={(e) => setKind(e.target.value)}><option value="">All</option><option value="branch">At the branch</option><option value="home">Home collections</option></select></label>
      </div>
      <Alert>{action.error ?? list.error}</Alert>
      {problems.length > 0 && <Alert kind="warn">{problems.length} home visit{problems.length === 1 ? ' has' : 's have'} field actions the branch did not accept. Open them to see why.</Alert>}

      <div className="card flush">
        {!list.data ? <Loading /> : !items.length ? <Empty>No appointments on this day.</Empty> : (
          <table className="data">
            <thead><tr><th>Time</th><th>Patient</th><th>Where</th><th>Tests</th><th>Status</th><th /></tr></thead>
            <tbody>
              {items.map((a) => {
                const [label, tone] = STATUS[a.status] ?? [a.status, ''];
                const rejected = a.events.filter((e) => e.outcome === 'rejected').length;
                return (
                  <tr key={a.id}>
                    <td className="nowrap"><b>{hhmm(a.starts_at)}</b><div className="small muted">to {hhmm(a.ends_at)}</div></td>
                    <td><Link href={`/patients/view/?id=${a.patient.id}`}>{patientName(a.patient)}</Link><div className="small muted">{a.patient.mrn}{a.patient.phone ? ` · ${a.patient.phone}` : ''}</div></td>
                    <td>
                      {a.kind === 'home' ? (
                        <>Home · {[a.address?.line1, a.address?.area].filter(Boolean).join(', ')}<div className="small muted">{a.assigned_name ? `Phlebotomist: ${a.assigned_name}` : 'Not assigned'}</div></>
                      ) : 'Branch'}
                    </td>
                    <td className="small">{a.tests.join(', ')}{a.order_no && <div><Link href={`/orders/view/?id=${a.order_id}`}>{a.order_no}</Link></div>}</td>
                    <td>
                      <span className={`badge ${tone}`}>{label}</span>
                      {rejected > 0 && <span className="badge danger" style={{ marginLeft: 4 }}>{rejected} not accepted</span>}
                      {a.status_reason && <div className="small muted">{a.status_reason}</div>}
                    </td>
                    <td className="right nowrap">
                      <button className="small ghost" onClick={() => setViewing(a)}>Details</button>
                      {manage && a.kind === 'branch' && a.status === 'booked' && <button className="small" onClick={() => act(a, 'check-in')}>Check in</button>}
                      {manage && a.kind === 'branch' && a.status === 'checked_in' && can('order:create') && (
                        <Link className="btn small primary" href={`/orders/new/?patient=${a.patient.id}&appointment=${a.id}&tests=${a.tests.join(',')}`}>Create order</Link>
                      )}
                      {manage && a.kind === 'home' && a.status === 'booked' && <AssignButton appt={a} onDone={list.reload} />}
                      {manage && a.status === 'booked' && Date.parse(a.starts_at) < Date.now() && a.kind === 'branch' && <button className="small ghost" onClick={() => act(a, 'no-show')}>No show</button>}
                      {manage && ['booked', 'checked_in'].includes(a.status) && <button className="small ghost" onClick={() => cancel(a)}>Cancel</button>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {booking && <BookDialog date={date} onClose={() => setBooking(false)} onDone={(d) => { setBooking(false); setDate(d); list.reload(); }} />}
      {schedule && <ScheduleDialog onClose={() => setSchedule(false)} />}
      {viewing && <DetailsDialog appt={viewing} onClose={() => setViewing(null)} />}
    </>
  );
}

function AssignButton({ appt, onDone }: { appt: Appointment; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const people = useLoad(() => (open ? api<{ items: { id: string; display_name: string }[] }>('/appointments/collectors') : Promise.resolve({ items: [] })), [open]);
  const { busy, error, run } = useAction();
  if (!open) return <button className="small" onClick={() => setOpen(true)}>{appt.assigned_to ? 'Reassign' : 'Assign'}</button>;
  return (
    <Dialog title="Assign phlebotomist" onClose={() => setOpen(false)}>
      <div className="body">
        <Alert>{error}</Alert>
        {!people.data ? <Loading /> : (
          <div className="btn-row stack">
            {people.data.items.map((u) => (
              <button key={u.id} disabled={busy || u.id === appt.assigned_to}
                onClick={async () => { if (await run(() => api(`/appointments/${appt.id}/assign`, { body: { user_id: u.id } }))) { setOpen(false); onDone(); } }}>
                {u.display_name}{u.id === appt.assigned_to ? ' (assigned)' : ''}
              </button>
            ))}
          </div>
        )}
      </div>
      <footer><button onClick={() => setOpen(false)}>Close</button></footer>
    </Dialog>
  );
}

function BookDialog({ date: initialDate, onClose, onDone }: { date: string; onClose: () => void; onDone: (date: string) => void }) {
  const [kind, setKind] = useState<'branch' | 'home'>('branch');
  const [date, setDate] = useState(initialDate < localDate() ? localDate() : initialDate);
  const [q, setQ] = useState('');
  const [patients, setPatients] = useState<{ id: string; mrn: string; given_name: string; family_name: string | null; phone: string | null }[]>([]);
  const [patient, setPatient] = useState<(typeof patients)[number] | null>(null);
  const [slot, setSlot] = useState('');
  const [tests, setTests] = useState('');
  const [notes, setNotes] = useState('');
  const [home, setHome] = useState({ line1: '', area: '', city: '', landmark: '', lat: '', lng: '', charge: '', assigned_to: '' });
  const slots = useLoad(() => api<{ slots: Slot[] }>(`/appointments/availability?date=${date}&kind=${kind}`), [date, kind]);
  const collectors = useLoad(() => (kind === 'home' ? api<{ items: { id: string; display_name: string }[] }>('/appointments/collectors') : Promise.resolve({ items: [] })), [kind]);
  const { busy, error, run } = useAction();

  useEffect(() => {
    if (q.trim().length < 2) return setPatients([]);
    const t = setTimeout(() => api<{ items: typeof patients }>(`/patients?q=${encodeURIComponent(q.trim())}`).then((r) => setPatients(r.items.slice(0, 6))).catch(() => {}), 250);
    return () => clearTimeout(t);
  }, [q]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!patient || !slot) return;
    const body = {
      kind, patient_id: patient.id, starts_at: slot, tests: tests.split(/[,\s]+/).map((t) => t.trim()).filter(Boolean), notes: notes.trim() || undefined,
      ...(kind === 'home' ? {
        home: {
          address: { line1: home.line1, area: home.area || undefined, city: home.city, landmark: home.landmark || undefined },
          ...(home.lat && home.lng ? { lat: Number(home.lat), lng: Number(home.lng) } : {}),
          ...(home.charge ? { charge_minor: Math.round(Number(home.charge) * 100) } : {}),
          ...(home.assigned_to ? { assigned_to: home.assigned_to } : {}),
        },
      } : {}),
    };
    if (await run(() => api('/appointments', { body }))) onDone(date);
  };

  return (
    <Dialog title="Book appointment" onClose={onClose} wide>
      <form onSubmit={submit}>
        <div className="body">
          <Alert>{error}</Alert>
          <div className="form-grid">
            <label className="field">Where<select value={kind} onChange={(e) => { setKind(e.target.value as 'branch' | 'home'); setSlot(''); }}><option value="branch">At the branch</option><option value="home">Home collection</option></select></label>
            <label className="field">Day<input type="date" min={localDate()} value={date} onChange={(e) => { setDate(e.target.value); setSlot(''); }} /></label>
            <label className="field wide">
              Patient
              {patient ? (
                <span className="btn-row"><b>{patientName(patient)}</b> <span className="muted">{patient.mrn}</span> <button type="button" className="small ghost" onClick={() => setPatient(null)}>Change</button></span>
              ) : (
                <>
                  <input placeholder="Name, MRN or phone" value={q} onChange={(e) => setQ(e.target.value)} />
                  {patients.length > 0 && (
                    <span className="pick-list">
                      {patients.map((p) => <button type="button" key={p.id} onClick={() => setPatient(p)}>{patientName(p)} <span className="muted">{p.mrn}{p.phone ? ` · ${p.phone}` : ''}</span></button>)}
                    </span>
                  )}
                  <span className="hint">Register new patients on the Patients page first.</span>
                </>
              )}
            </label>
          </div>
          <h3 style={{ marginTop: 14 }}>Time</h3>
          {!slots.data ? <Loading /> : !slots.data.slots.length ? <p className="muted">No slots on this day. Set the opening hours first.</p> : (
            <div className="slots">
              {slots.data.slots.map((s) => (
                <button type="button" key={s.starts_at} disabled={!s.free || Date.parse(s.starts_at) < Date.now()} className={slot === s.starts_at ? 'primary' : ''} onClick={() => setSlot(s.starts_at)}>
                  {hhmm(s.starts_at)} <small>{s.free} free</small>
                </button>
              ))}
            </div>
          )}
          <div className="form-grid" style={{ marginTop: 12 }}>
            <label className="field wide">Tests<input required value={tests} onChange={(e) => setTests(e.target.value)} placeholder="Test or panel codes, e.g. CBC, LIPID" /></label>
            {kind === 'home' && (
              <>
                <label className="field wide">Address<input required value={home.line1} onChange={(e) => setHome({ ...home, line1: e.target.value })} placeholder="House, street" /></label>
                <label className="field">Area<input value={home.area} onChange={(e) => setHome({ ...home, area: e.target.value })} /></label>
                <label className="field">City<input required value={home.city} onChange={(e) => setHome({ ...home, city: e.target.value })} /></label>
                <label className="field">Landmark<input value={home.landmark} onChange={(e) => setHome({ ...home, landmark: e.target.value })} /></label>
                <label className="field">Latitude<input inputMode="decimal" value={home.lat} onChange={(e) => setHome({ ...home, lat: e.target.value })} /></label>
                <label className="field">Longitude<input inputMode="decimal" value={home.lng} onChange={(e) => setHome({ ...home, lng: e.target.value })} /></label>
                <label className="field">Home collection charge<input inputMode="decimal" value={home.charge} onChange={(e) => setHome({ ...home, charge: e.target.value })} placeholder="Lab default" /></label>
                <label className="field">Phlebotomist<select value={home.assigned_to} onChange={(e) => setHome({ ...home, assigned_to: e.target.value })}><option value="">Assign later</option>{collectors.data?.items.map((u) => <option key={u.id} value={u.id}>{u.display_name}</option>)}</select></label>
              </>
            )}
            <label className="field wide">Notes<input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. fasting, gate code" /></label>
          </div>
        </div>
        <footer><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !patient || !slot}>Book</button></footer>
      </form>
    </Dialog>
  );
}

function ScheduleDialog({ onClose }: { onClose: () => void }) {
  const sched = useLoad(() => api<{ rules: Rule[]; version: number }>('/appointments/schedule'), []);
  const [rules, setRules] = useState<Rule[] | null>(null);
  const { busy, error, run } = useAction();
  const rows = rules ?? sched.data?.rules ?? [];
  const set = (i: number, patch: Partial<Rule>) => setRules(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const save = async () => {
    if (await run(() => api('/appointments/schedule', { method: 'PUT', body: { rules: rows }, headers: { 'If-Match': `"${sched.data?.version ?? 0}"` } }))) onClose();
  };
  return (
    <Dialog title="Opening hours for bookings" onClose={onClose} wide>
      <div className="body">
        <Alert>{error ?? sched.error}</Alert>
        {!sched.data ? <Loading /> : (
          <table className="data">
            <thead><tr><th>For</th><th>Days</th><th>From</th><th>To</th><th>Slot (min)</th><th>Places</th><th /></tr></thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i}>
                  <td><select aria-label="For" value={r.kind} onChange={(e) => set(i, { kind: e.target.value as Rule['kind'] })}><option value="branch">Branch</option><option value="home">Home</option></select></td>
                  <td className="nowrap">
                    {DAYS.map((d, k) => (
                      <label key={d} className="day-check"><input type="checkbox" checked={r.weekdays.includes(k + 1)}
                        onChange={(e) => set(i, { weekdays: e.target.checked ? [...r.weekdays, k + 1].sort() : r.weekdays.filter((x) => x !== k + 1) })} />{d}</label>
                    ))}
                  </td>
                  <td><input aria-label="From" type="time" value={r.start} onChange={(e) => set(i, { start: e.target.value })} /></td>
                  <td><input aria-label="To" type="time" value={r.end} onChange={(e) => set(i, { end: e.target.value })} /></td>
                  <td><input aria-label="Slot minutes" inputMode="numeric" value={r.slot_minutes} onChange={(e) => set(i, { slot_minutes: Number(e.target.value) || 0 })} style={{ width: 60 }} /></td>
                  <td><input aria-label="Places per slot" inputMode="numeric" value={r.capacity} onChange={(e) => set(i, { capacity: Number(e.target.value) || 0 })} style={{ width: 50 }} /></td>
                  <td><button type="button" className="small ghost" aria-label="Remove" onClick={() => setRules(rows.filter((_, j) => j !== i))}>✕</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <button type="button" className="small" style={{ marginTop: 8 }} onClick={() => setRules([...rows, { kind: 'branch', weekdays: [1, 2, 3, 4, 5, 6], start: '08:00', end: '13:00', slot_minutes: 15, capacity: 2 }])}>Add hours</button>
      </div>
      <footer><button onClick={onClose}>Cancel</button><button className="primary" disabled={busy || !sched.data} onClick={save}>Save</button></footer>
    </Dialog>
  );
}

const ACTION: Record<string, string> = {
  book: 'Booked', assign: 'Assigned', cancel: 'Cancelled', check_in: 'Checked in', complete: 'Completed', no_show: 'No show',
  arrive: 'Arrived (field)', collect: 'Tube collected (field)', pay: 'Payment (field)', fail: 'Not collected (field)',
};

function DetailsDialog({ appt, onClose }: { appt: Appointment; onClose: () => void }) {
  return (
    <Dialog title={`${patientName(appt.patient)} · ${shortTime(appt.starts_at)}`} onClose={onClose} wide>
      <div className="body">
        {appt.kind === 'home' && (
          <p>
            {appt.address?.line1}, {[appt.address?.area, appt.address?.city].filter(Boolean).join(', ')}
            {appt.invoice && <> · {appt.invoice.balance_minor ? `Due ${money(appt.invoice.balance_minor, appt.invoice.currency)}` : 'Paid'}</>}
          </p>
        )}
        {appt.specimens && <p className="small">Tubes: {appt.specimens.map((s) => `${s.accession_no} (${s.status})`).join(', ')}</p>}
        <table className="data">
          <thead><tr><th>When</th><th>What</th><th>By</th><th>Result</th></tr></thead>
          <tbody>
            {appt.events.map((e) => (
              <tr key={e.id}>
                <td className="nowrap">{shortTime(e.at)}</td>
                <td>{ACTION[e.action] ?? e.action}</td>
                <td className="small">{e.by_name}</td>
                <td>{e.outcome === 'rejected' ? <span className="warn-text">Not accepted: {e.detail}</span> : <span className="muted">OK</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <footer><button onClick={onClose}>Close</button></footer>
    </Dialog>
  );
}
