'use client';

import { FormEvent, useEffect, useState } from 'react';
import { Alert, Loading, useAction, useLoad } from '@/components/ui';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';

interface Tenant {
  id: string; name: string; slug: string; country: string; currency: string; timezone: string; subscription_state: string; version: number;
  settings: {
    offline_authorization?: boolean; single_person_departments?: string[]; discount_limit_pct?: number; home_collection_charge_minor?: number;
    appointment_reminder_hours?: number[]; notify_channels?: string[]; default_language?: string; critical_alert_phones?: string[]; inventory_expiry_alert_days?: number;
  };
}

const CHANNELS: [string, string][] = [['sms', 'SMS'], ['whatsapp', 'WhatsApp'], ['email', 'Email']];

/** Lab-wide policies. Saved in the cloud; every branch server receives them with the next sync. */
export default function SettingsPage() {
  const { me, can } = useSession();
  const t = useLoad(() => api<Tenant>('/tenant'), []);
  const catalog = useLoad(() => api<{ departments: { code: string; name: string }[] }>('/catalog').catch(() => ({ departments: [] })), []);
  const [f, setF] = useState<Record<string, string | boolean | string[]> | null>(null);
  const { busy, error, run } = useAction();
  const [saved, setSaved] = useState(false);
  const edit = me.mode === 'cloud' && can('tenant:manage');

  useEffect(() => {
    const s = t.data?.settings;
    if (!s) return;
    setF({
      offline_authorization: !!s.offline_authorization,
      single_person_departments: s.single_person_departments ?? [],
      discount_limit_pct: String(s.discount_limit_pct ?? 0),
      home_collection_charge: s.home_collection_charge_minor !== undefined ? String(s.home_collection_charge_minor / 100) : '0',
      reminder_hours: (s.appointment_reminder_hours ?? [24, 2]).join(', '),
      notify_channels: s.notify_channels ?? ['sms', 'email'],
      default_language: s.default_language ?? 'en',
      critical_alert_phones: (s.critical_alert_phones ?? []).join(', '),
      expiry_days: String(s.inventory_expiry_alert_days ?? 30),
    });
  }, [t.data]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!f) return;
    setSaved(false);
    const list = (v: unknown) => String(v).split(',').map((x) => x.trim()).filter(Boolean);
    const body = {
      offline_authorization: f.offline_authorization,
      single_person_departments: f.single_person_departments,
      discount_limit_pct: Number(f.discount_limit_pct),
      home_collection_charge_minor: Math.round(Number(f.home_collection_charge) * 100),
      appointment_reminder_hours: list(f.reminder_hours).map(Number),
      notify_channels: f.notify_channels,
      default_language: f.default_language,
      critical_alert_phones: list(f.critical_alert_phones),
      inventory_expiry_alert_days: Number(f.expiry_days),
    };
    if (await run(() => api('/tenant/settings', { method: 'PATCH', body }))) {
      setSaved(true);
      t.reload();
    }
  };

  if (!t.data || !f) return t.error ? <Alert>{t.error}</Alert> : <Loading />;
  const set = (k: string, v: string | boolean | string[]) => setF({ ...f, [k]: v });
  const toggle = (k: string, v: string, on: boolean) => set(k, on ? [...(f[k] as string[]), v] : (f[k] as string[]).filter((x) => x !== v));
  const cur = t.data.currency;

  return (
    <form onSubmit={submit}>
      <div className="page-head">
        <div>
          <h1>Lab settings</h1>
          <p>{t.data.name} · {t.data.slug} · {t.data.country} · {cur} · {t.data.timezone}{!edit && ' · read-only here'}</p>
        </div>
        {edit && <button className="primary" disabled={busy}>Save</button>}
      </div>
      <Alert>{error}</Alert>
      {saved && <Alert kind="ok">Saved. Branch servers receive the change with their next sync.</Alert>}
      <fieldset disabled={!edit} className="settings">
        <div className="card">
          <h2>Results</h2>
          <label className="check"><input type="checkbox" checked={!!f.offline_authorization} onChange={(e) => set('offline_authorization', e.target.checked)} />
            Pathologists may authorize results while a branch server is offline (AUT-006)</label>
          <p className="small muted">Offline authorizations are checked when they reach the cloud; a signer without the right opens a review case.</p>
          <div style={{ marginTop: 10 }}>
            <div className="small muted">Departments where the same person may enter and verify a result (RES-007)</div>
            {(catalog.data?.departments ?? []).map((d) => (
              <label key={d.code} className="check" style={{ marginRight: 12 }}>
                <input type="checkbox" checked={(f.single_person_departments as string[]).includes(d.code)} onChange={(e) => toggle('single_person_departments', d.code, e.target.checked)} />{d.name}
              </label>
            ))}
          </div>
        </div>
        <div className="card">
          <h2>Billing and visits</h2>
          <div className="form-grid">
            <label className="field">Discount without a supervisor, up to (%)<input inputMode="decimal" value={String(f.discount_limit_pct)} onChange={(e) => set('discount_limit_pct', e.target.value)} /></label>
            <label className="field">Home collection charge ({cur})<input inputMode="decimal" value={String(f.home_collection_charge)} onChange={(e) => set('home_collection_charge', e.target.value)} /></label>
            <label className="field">Appointment reminders, hours before<input value={String(f.reminder_hours)} onChange={(e) => set('reminder_hours', e.target.value)} placeholder="24, 2" /></label>
            <label className="field">Warn before a lot expires (days)<input inputMode="numeric" value={String(f.expiry_days)} onChange={(e) => set('expiry_days', e.target.value)} /></label>
          </div>
        </div>
        <div className="card">
          <h2>Messages</h2>
          <div className="small muted">Channels for patient messages</div>
          {CHANNELS.map(([k, n]) => (
            <label key={k} className="check" style={{ marginRight: 12 }}><input type="checkbox" checked={(f.notify_channels as string[]).includes(k)} onChange={(e) => toggle('notify_channels', k, e.target.checked)} />{n}</label>
          ))}
          <div className="form-grid" style={{ marginTop: 10 }}>
            <label className="field">Default language<select value={String(f.default_language)} onChange={(e) => set('default_language', e.target.value)}><option value="en">English</option><option value="ur">Urdu</option></select></label>
            <label className="field wide">Phones for critical-value SMS<input value={String(f.critical_alert_phones)} onChange={(e) => set('critical_alert_phones', e.target.value)} placeholder="0300 1234567, 0321 7654321" /><span className="hint">Staff with an email who can acknowledge criticals are emailed as well</span></label>
          </div>
        </div>
      </fieldset>
      {edit && <p className="small muted">Saving asks for your password.</p>}
    </form>
  );
}
