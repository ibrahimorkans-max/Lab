'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { FormEvent, useEffect, useState } from 'react';
import { Alert, Dialog, Empty, useAction } from '@/components/ui';
import { api, ApiError, isQueued, Queued } from '@/lib/api';
import { ageFrom, patientName, sexLabel } from '@/lib/format';
import { NotSaved } from '@/components/Degraded';
import { uuidv7 } from '@/lib/workstation';
import { useSession } from '@/lib/session';

interface PatientRow {
  id: string;
  mrn: string;
  given_name: string;
  family_name: string | null;
  sex: string;
  birth_date: string | null;
  phone: string | null;
}

/** UI-003: search as you type, register with a duplicate check. */
export default function PatientsPage() {
  const { me, can } = useSession();
  const params = useSearchParams();
  const router = useRouter();
  const [q, setQ] = useState(params.get('q') ?? '');
  const [rows, setRows] = useState<PatientRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [registering, setRegistering] = useState(false);

  useEffect(() => setQ(params.get('q') ?? ''), [params]);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) {
      setRows(null);
      return;
    }
    const t = setTimeout(() => {
      api<{ items: PatientRow[] }>(`/patients?q=${encodeURIComponent(term)}`)
        .then((r) => {
          setRows(r.items);
          setError(null);
        })
        .catch((e) => setError(e.message));
    }, 250);
    return () => clearTimeout(t);
  }, [q]);

  const canRegister = can('patient:create') && me.mode === 'node';
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Patients</h1>
          <p>Search by name, MRN, phone number or ID number.</p>
        </div>
        {canRegister && (
          <button className="primary" onClick={() => setRegistering(true)}>
            Register patient
          </button>
        )}
      </div>
      <div className="card flush">
        <div className="card-head">
          <input
            aria-label="Search patients"
            placeholder="Type at least 2 characters"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            autoFocus
            style={{ width: '100%', maxWidth: 420 }}
          />
        </div>
        <Alert>{error}</Alert>
        {rows === null ? (
          <Empty>Start typing to find a patient.</Empty>
        ) : rows.length === 0 ? (
          <Empty>
            No patient found.{' '}
            {canRegister && (
              <button className="small" onClick={() => setRegistering(true)}>
                Register a new patient
              </button>
            )}
          </Empty>
        ) : (
          <table className="data">
            <thead>
              <tr><th>MRN</th><th>Name</th><th>Sex</th><th>Age</th><th>Date of birth</th><th>Phone</th></tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id} className="clickable" onClick={() => router.push(`/patients/view/?id=${p.id}`)}>
                  <td className="mono"><Link href={`/patients/view/?id=${p.id}`}>{p.mrn}</Link></td>
                  <td>{patientName(p)}</td>
                  <td>{sexLabel(p.sex)}</td>
                  <td>{ageFrom(p.birth_date)}</td>
                  <td>{p.birth_date ?? '—'}</td>
                  <td>{p.phone ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {registering && <RegisterDialog initialName={q} onClose={() => setRegistering(false)} onCreated={(id) => router.push(`/patients/view/?id=${id}`)} />}
    </>
  );
}

interface Candidate extends PatientRow {
  reason: 'same_identifier' | 'same_phone_name_dob';
}

function RegisterDialog({ initialName, onClose, onCreated }: { initialName: string; onClose: () => void; onCreated: (id: string) => void }) {
  const looksLikeName = /^[\p{L}\s'.-]+$/u.test(initialName.trim());
  const [first, ...rest] = looksLikeName ? initialName.trim().split(/\s+/) : [''];
  const [f, setF] = useState({
    given_name: first ?? '', family_name: rest.join(' '), sex: '', birth_date: '', birth_date_estimated: false, phone: '', email: '',
    id_type: 'CNIC', id_value: '', consent: true,
  });
  const [candidates, setCandidates] = useState<Candidate[] | null>(null);
  const { busy, error, run } = useAction();
  const set = (k: keyof typeof f) => (e: { target: { value: string; checked?: boolean; type?: string } }) =>
    setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });

  // One id per registration attempt, so a capture replayed from Degraded mode cannot create the patient twice.
  const [clientId] = useState(() => uuidv7());
  const [savedLocally, setSavedLocally] = useState(false);
  const save = async (confirmNotDuplicate: boolean) => {
    const body = {
      id: clientId,
      given_name: f.given_name.trim(),
      family_name: f.family_name.trim() || undefined,
      sex: f.sex,
      birth_date: f.birth_date || undefined,
      birth_date_estimated: f.birth_date_estimated,
      phone: f.phone.trim() || undefined,
      email: f.email.trim() || undefined,
      identifiers: f.id_value.trim() ? [{ type: f.id_type, value: f.id_value.trim() }] : [],
      consents: [{ type: 'laboratory_testing', text_version: 'v1', granted: f.consent }],
      confirm_not_duplicate: confirmNotDuplicate,
    };
    const created = await run(async () => {
      try {
        return await api<{ id: string } | Queued>('/patients', {
          body, offline: { kind: 'patient', label: `Registration of ${[body.given_name, body.family_name].filter(Boolean).join(' ')}`, ref: clientId },
        });
      } catch (e) {
        if (e instanceof ApiError && e.code === 'possible_duplicate') {
          setCandidates(e.problem.candidates as Candidate[]);
          return undefined;
        }
        throw e;
      }
    });
    if (isQueued(created)) setSavedLocally(true);
    else if (created) onCreated(created.id);
  };

  if (savedLocally) {
    return (
      <Dialog title="Saved on this computer" onClose={onClose}>
        <div className="body">
          <Alert kind="warn">The branch server cannot be reached. {f.given_name} is registered on this computer and is sent, with a duplicate check, as soon as the server is back. <NotSaved refId={clientId} /></Alert>
          <p className="small muted">Collect the samples as usual; create the order once the server is reachable.</p>
        </div>
        <footer><button className="primary" onClick={onClose}>Done</button></footer>
      </Dialog>
    );
  }

  if (candidates) {
    return (
      <Dialog title="Is this patient already registered?" onClose={onClose} wide>
        <div className="body">
          <Alert kind="warn">These records look like the same person. Open the existing record instead of creating a duplicate.</Alert>
          <table className="data">
            <thead><tr><th>MRN</th><th>Name</th><th>Date of birth</th><th>Phone</th><th>Why</th><th /></tr></thead>
            <tbody>
              {candidates.map((c) => (
                <tr key={c.id}>
                  <td className="mono">{c.mrn}</td>
                  <td>{patientName(c)}</td>
                  <td>{c.birth_date ?? '—'}</td>
                  <td>{c.phone ?? '—'}</td>
                  <td className="small">{c.reason === 'same_identifier' ? 'Same ID number' : 'Same phone, name and birth date'}</td>
                  <td><button className="small primary" onClick={() => onCreated(c.id)}>Use this patient</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <footer>
          <button onClick={() => setCandidates(null)}>Back to the form</button>
          <button className="danger" disabled={busy} onClick={() => save(true)}>It's a different person – register</button>
        </footer>
      </Dialog>
    );
  }

  const submit = (e: FormEvent) => {
    e.preventDefault();
    save(false);
  };
  return (
    <Dialog title="Register patient" onClose={onClose} wide>
      <form onSubmit={submit}>
        <div className="body">
          <Alert>{error}</Alert>
          <div className="form-grid">
            <label className="field">First name<input value={f.given_name} onChange={set('given_name')} required autoFocus /></label>
            <label className="field">Last name<input value={f.family_name} onChange={set('family_name')} /></label>
            <label className="field">
              Sex
              <select value={f.sex} onChange={set('sex')} required>
                <option value="">Choose…</option>
                <option value="F">Female</option>
                <option value="M">Male</option>
                <option value="U">Unknown</option>
              </select>
            </label>
            <label className="field">
              Date of birth
              <input type="date" value={f.birth_date} onChange={set('birth_date')} max={new Date().toISOString().slice(0, 10)} />
            </label>
            <label className="check" style={{ alignSelf: 'end' }}>
              <input type="checkbox" checked={f.birth_date_estimated} onChange={set('birth_date_estimated')} /> Date of birth is estimated
            </label>
            <label className="field">Phone<input type="tel" value={f.phone} onChange={set('phone')} /></label>
            <label className="field">Email<input type="email" value={f.email} onChange={set('email')} /></label>
            <label className="field">
              ID type
              <select value={f.id_type} onChange={set('id_type')}>
                <option value="CNIC">CNIC</option>
                <option value="PASSPORT">Passport</option>
                <option value="B_FORM">B-Form (child)</option>
                <option value="OTHER">Other</option>
              </select>
            </label>
            <label className="field">ID number<input value={f.id_value} onChange={set('id_value')} /></label>
            <label className="check wide">
              <input type="checkbox" checked={f.consent} onChange={set('consent')} /> Patient consents to laboratory testing and data processing
            </label>
          </div>
        </div>
        <footer>
          <button type="button" onClick={onClose}>Cancel</button>
          <button className="primary" disabled={busy}>{busy ? 'Saving…' : 'Register'}</button>
        </footer>
      </form>
    </Dialog>
  );
}

