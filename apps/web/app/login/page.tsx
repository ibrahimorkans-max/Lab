'use client';

import { useRouter } from 'next/navigation';
import { FormEvent, useEffect, useState } from 'react';
import { Alert } from '@/components/ui';
import { ApiError, login, messageOf } from '@/lib/api';

const TENANT_KEY = 'lims.tenant';

/** UI-001. The lab code is remembered on this workstation; the password never is. */
export default function LoginPage() {
  const router = useRouter();
  const [tenant, setTenant] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [needTotp, setNeedTotp] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    try {
      setTenant(localStorage.getItem(TENANT_KEY) ?? '');
      setNotice(sessionStorage.getItem('lims.notice'));
      sessionStorage.removeItem('lims.notice');
    } catch {
      /* storage blocked */
    }
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(tenant.trim().toLowerCase(), username.trim(), password, needTotp ? totp : undefined);
      try {
        localStorage.setItem(TENANT_KEY, tenant.trim().toLowerCase());
      } catch {
        /* ignore */
      }
      router.replace('/');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'mfa_required') {
        setNeedTotp(true);
        setError(null);
      } else {
        setError(messageOf(err));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <div className="card">
        <h1>Sign in</h1>
        <p className="muted" style={{ margin: 0 }}>Laboratory information system</p>
        <form onSubmit={submit}>
          <Alert kind="warn">{notice}</Alert>
          <Alert>{error}</Alert>
          <label className="field">
            Lab code
            <input value={tenant} onChange={(e) => setTenant(e.target.value)} autoComplete="organization" required autoFocus={!tenant} />
          </label>
          <label className="field">
            Username
            <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required autoFocus={!!tenant} />
          </label>
          <label className="field">
            Password
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
          </label>
          {needTotp && (
            <label className="field">
              Authenticator code
              <input inputMode="numeric" pattern="\d{6}" maxLength={6} value={totp} onChange={(e) => setTotp(e.target.value)} autoComplete="one-time-code" autoFocus required />
            </label>
          )}
          <button className="primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
        </form>
      </div>
    </div>
  );
}
