'use client';

import { FormEvent, useState } from 'react';
import { Alert, Dialog, Empty, Loading, useAction, useLoad } from '@/components/ui';
import { api } from '@/lib/api';
import { shortTime } from '@/lib/format';
import { useSession } from '@/lib/session';

interface Delivery {
  id: string; event: string; channel: string; recipient: string; recipient_kind: string; status: string; status_reason: string | null;
  attempts: number; last_error: string | null; sent_at: string | null; delivered_at: string | null; created_at: string; patient_name: string | null;
}
interface Template { event: string; channel: string; language: string; custom: boolean; version: number; subject: string | null; body: string }
interface RequestRow { id: string; event: string; send_after: string; created_at: string; patient_name: string | null; synced: boolean }

const EVENT: Record<string, string> = {
  report_ready: 'Report ready', appointment_booked: 'Booking confirmed', appointment_reminder: 'Appointment reminder', critical_result: 'Critical result (staff)',
};
const STATUS: Record<string, [string, string]> = {
  waiting: ['Waiting', 'info'], queued: ['Retrying', 'warn'], sending: ['Sending', 'info'], sent: ['Sent', 'primary'], delivered: ['Delivered', 'ok'],
  failed: ['Failed', 'danger'], skipped: ['Not sent', ''],
};
const VARIABLES: Record<string, string[]> = {
  report_ready: ['lab_name', 'branch_name', 'patient_name', 'order_no', 'report_status', 'report_link'],
  appointment_booked: ['lab_name', 'branch_name', 'patient_name', 'appointment_time', 'visit_kind', 'preparation', 'portal_link'],
  appointment_reminder: ['lab_name', 'branch_name', 'patient_name', 'appointment_time', 'visit_kind', 'preparation'],
  critical_result: ['lab_name', 'branch_name', 'order_no', 'mrn', 'test_name', 'value', 'flag'],
};
const mask = (to: string) => (to.includes('@') ? to.replace(/^(.{2}).*(@.*)$/, '$1…$2') : `…${to.slice(-4)}`);

/** Spec module 14: messages to patients and staff. They are sent from the cloud only (NTF-002). */
export default function MessagesPage() {
  const { me } = useSession();
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Messages</h1>
          <p>{me.mode === 'node'
            ? 'Messages are asked for here and sent from the cloud once their event has synced and is confirmed there.'
            : 'SMS, WhatsApp and email sent to patients and staff. A message is sent once its event is confirmed in the cloud, and never twice.'}</p>
        </div>
      </div>
      {me.mode === 'node' ? <NodeRequests /> : <CloudMessages />}
    </>
  );
}

function NodeRequests() {
  const r = useLoad(() => api<{ items: RequestRow[] }>('/notifications/requests'), []);
  return (
    <div className="card flush">
      <Alert>{r.error}</Alert>
      {!r.data ? <Loading /> : !r.data.items.length ? <Empty>No messages asked for yet.</Empty> : (
        <table className="data">
          <thead><tr><th>When</th><th>Message</th><th>For</th><th>Not before</th><th>Reached the cloud</th></tr></thead>
          <tbody>
            {r.data.items.map((x) => (
              <tr key={x.id}>
                <td className="nowrap">{shortTime(x.created_at)}</td><td>{EVENT[x.event] ?? x.event}</td><td>{x.patient_name ?? '—'}</td>
                <td className="nowrap">{shortTime(x.send_after)}</td>
                <td>{x.synced ? <span className="badge ok">Yes</span> : <span className="badge warn">Waiting to sync</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function CloudMessages() {
  const { can } = useSession();
  const [tab, setTab] = useState<'log' | 'templates'>('log');
  return (
    <>
      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'log'} className={tab === 'log' ? 'active' : ''} onClick={() => setTab('log')}>Sent and pending</button>
        <button role="tab" aria-selected={tab === 'templates'} className={tab === 'templates' ? 'active' : ''} onClick={() => setTab('templates')}>Templates</button>
      </div>
      {tab === 'log' ? <Log manage={can('notification:manage')} /> : <Templates manage={can('notification:manage')} />}
    </>
  );
}

function Log({ manage }: { manage: boolean }) {
  const [status, setStatus] = useState('');
  const list = useLoad(() => api<{ items: Delivery[]; counts: Record<string, number> }>(`/notifications${status ? `?status=${status}` : ''}`), [status]);
  const action = useAction();
  const retry = async (d: Delivery) => {
    if (await action.run(() => api(`/notifications/${d.id}/retry`, { method: 'POST' }))) list.reload();
  };
  return (
    <>
      <div className="btn-row" style={{ marginBottom: 12 }}>
        {['', 'waiting', 'queued', 'sent', 'delivered', 'failed', 'skipped'].map((s) => (
          <button key={s} className={`small ${status === s ? 'primary' : ''}`} onClick={() => setStatus(s)}>
            {s ? STATUS[s][0] : 'All'}{s && list.data?.counts[s] ? ` · ${list.data.counts[s]}` : ''}
          </button>
        ))}
      </div>
      <Alert>{action.error ?? list.error}</Alert>
      <div className="card flush">
        {!list.data ? <Loading /> : !list.data.items.length ? <Empty>No messages.</Empty> : (
          <table className="data">
            <thead><tr><th>When</th><th>Message</th><th>To</th><th>Status</th><th /></tr></thead>
            <tbody>
              {list.data.items.map((d) => {
                const [label, tone] = STATUS[d.status] ?? [d.status, ''];
                return (
                  <tr key={d.id}>
                    <td className="nowrap">{shortTime(d.created_at)}</td>
                    <td>{EVENT[d.event] ?? d.event}{d.patient_name && <div className="small muted">{d.patient_name}</div>}</td>
                    <td className="small">{d.channel.toUpperCase()} · <span className="mono">{mask(d.recipient)}</span>{d.recipient_kind === 'staff' && <span className="badge" style={{ marginLeft: 4 }}>staff</span>}</td>
                    <td>
                      <span className={`badge ${tone}`}>{label}</span>
                      {d.attempts > 1 && <span className="small muted"> · {d.attempts} tries</span>}
                      {(d.status_reason || d.last_error) && <div className="small muted">{d.status_reason ?? d.last_error}</div>}
                    </td>
                    <td className="right">{manage && d.status === 'failed' && !d.status_reason?.startsWith('Interrupted') && <button className="small" onClick={() => retry(d)}>Send again</button>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}

function Templates({ manage }: { manage: boolean }) {
  const list = useLoad(() => api<{ items: Template[] }>('/notifications/templates'), []);
  const [language, setLanguage] = useState('en');
  const [editing, setEditing] = useState<Template | null>(null);
  return (
    <>
      <label className="field" style={{ maxWidth: 200, marginBottom: 12 }}>Language
        <select value={language} onChange={(e) => setLanguage(e.target.value)}><option value="en">English</option><option value="ur">Urdu</option></select>
      </label>
      <Alert>{list.error}</Alert>
      <div className="card flush">
        {!list.data ? <Loading /> : (
          <table className="data">
            <thead><tr><th>Message</th><th>Channel</th><th>Wording</th><th /></tr></thead>
            <tbody>
              {list.data.items.filter((t) => t.language === language).map((t) => (
                <tr key={`${t.event}-${t.channel}`}>
                  <td>{EVENT[t.event]}</td>
                  <td className="small">{t.channel.toUpperCase()}{t.custom ? <span className="badge primary" style={{ marginLeft: 4 }}>custom</span> : <span className="badge" style={{ marginLeft: 4 }}>built-in</span>}</td>
                  <td className="small" dir="auto" style={{ maxWidth: 480 }}>{t.subject && <b>{t.subject}<br /></b>}{t.body}</td>
                  <td className="right">{manage && <button className="small" onClick={() => setEditing(t)}>Edit</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {editing && <TemplateDialog t={editing} onClose={() => setEditing(null)} onDone={() => { setEditing(null); list.reload(); }} />}
    </>
  );
}

function TemplateDialog({ t, onClose, onDone }: { t: Template; onClose: () => void; onDone: () => void }) {
  const [subject, setSubject] = useState(t.subject ?? '');
  const [body, setBody] = useState(t.body);
  const { busy, error, run } = useAction();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const req = { event: t.event, channel: t.channel, language: t.language, subject: t.channel === 'email' ? subject : undefined, body };
    if (await run(() => api('/notifications/templates', { method: 'PUT', body: req, headers: { 'If-Match': `"${t.version}"` } }))) onDone();
  };
  return (
    <Dialog title={`${EVENT[t.event]} · ${t.channel.toUpperCase()} · ${t.language === 'ur' ? 'Urdu' : 'English'}`} onClose={onClose} wide>
      <form onSubmit={submit}>
        <div className="body">
          <Alert>{error}</Alert>
          {t.channel === 'email' && <label className="field">Subject<input value={subject} onChange={(e) => setSubject(e.target.value)} dir="auto" /></label>}
          <label className="field" style={{ marginTop: 10 }}>Text
            <textarea rows={5} value={body} onChange={(e) => setBody(e.target.value)} dir="auto" required />
            {t.channel === 'sms' && <span className="hint">{body.length} characters{body.length > 160 ? ` · about ${Math.ceil(body.length / 153)} SMS` : ''}</span>}
          </label>
          <p className="small muted">Available: {VARIABLES[t.event].map((v) => <code key={v} style={{ marginRight: 6 }}>{`{{${v}}}`}</code>)}</p>
        </div>
        <footer><button type="button" onClick={onClose}>Cancel</button><button className="primary" disabled={busy}>Save</button></footer>
      </form>
    </Dialog>
  );
}
