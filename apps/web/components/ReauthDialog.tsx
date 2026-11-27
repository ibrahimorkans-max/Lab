'use client';

import { FormEvent, useEffect, useRef, useState } from 'react';
import { api, messageOf, setReauthPrompt } from '@/lib/api';
import { Alert, Dialog } from './ui';

/**
 * IAM-007: sensitive actions (authorize, amend, resolve…) need the password again
 * within 5 minutes. When the API says so, this dialog asks, confirms it with the
 * server, and the original request is retried automatically.
 */
export function ReauthDialog() {
  const [pending, setPending] = useState<((ok: boolean) => void) | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setReauthPrompt(() => new Promise<boolean>((resolve) => setPending(() => resolve)));
    return () => setReauthPrompt(null);
  }, []);
  useEffect(() => {
    if (pending) setTimeout(() => input.current?.focus(), 0);
  }, [pending]);

  if (!pending) return null;
  const close = (ok: boolean) => {
    pending(ok);
    setPending(null);
    setPassword('');
    setError(null);
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api('/auth/reauth', { body: { password } });
      close(true);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title="Confirm it's you" onClose={() => close(false)}>
      <form onSubmit={submit}>
        <div className="body">
          <p className="muted" style={{ marginTop: 0 }}>This action is recorded with your electronic signature. Enter your password to continue.</p>
          <Alert>{error}</Alert>
          <label className="field">
            Password
            <input ref={input} type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </label>
        </div>
        <footer>
          <button type="button" onClick={() => close(false)}>Cancel</button>
          <button className="primary" disabled={busy || !password}>Confirm</button>
        </footer>
      </form>
    </Dialog>
  );
}
