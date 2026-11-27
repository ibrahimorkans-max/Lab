'use client';

import { ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { messageOf } from '@/lib/api';
import { FLAG_LABEL, STATUS_LABEL } from '@/lib/format';

/** Loads data on mount and on demand; keeps the last good data while reloading. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const ref = useRef(load);
  ref.current = load;
  const reload = useCallback(async () => {
    setLoading(true);
    try {
      setData(await ref.current());
      setError(null);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setLoading(false);
    }
  }, []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => void reload(), deps);
  return { data, error, loading, reload, setData };
}

/** Runs an action, tracking busy state and its error message. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      setError(messageOf(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, setError, run };
}

export function Alert({ kind = 'error', children }: { kind?: 'error' | 'warn' | 'ok' | 'info'; children: ReactNode }) {
  if (!children) return null;
  return (
    <div className={`alert ${kind}`} role={kind === 'error' ? 'alert' : 'status'}>
      {children}
    </div>
  );
}

export function Flag({ flag }: { flag: string | null | undefined }) {
  if (!flag) return null;
  return (
    <span className={`flag ${flag}`} title={FLAG_LABEL[flag] ?? flag}>
      {flag === 'N' ? 'Normal' : (FLAG_LABEL[flag] ?? flag)}
    </span>
  );
}

const STATUS_TONE: Record<string, string> = {
  authorized: 'ok', reported: 'ok', final: 'ok', received: 'info', in_process: 'info', resulted: 'info', entered: 'info',
  verified: 'primary', collected: 'primary', corrected: 'warn', preliminary: 'warn', rejected: 'danger', cancelled: 'danger',
};

export function Status({ value }: { value: string }) {
  return <span className={`badge ${STATUS_TONE[value] ?? ''}`}>{STATUS_LABEL[value] ?? value}</span>;
}

/** Spec section 9: every screen distinguishes "saved locally" from "synchronized". */
export function SyncBadge({ unsynced }: { unsynced: number | undefined }) {
  if (unsynced === undefined) return null;
  return unsynced > 0 ? (
    <span className="badge warn" title="Saved on this branch server; not yet confirmed by the cloud">Saved locally · {unsynced} to sync</span>
  ) : (
    <span className="badge ok" title="Confirmed by the cloud">Synced</span>
  );
}

export function Priority({ value }: { value: string }) {
  if (value === 'routine') return <span className="muted">Routine</span>;
  return <span className={`prio-${value}`}>{value.toUpperCase()}</span>;
}

export function Dialog({ title, children, onClose, wide }: { title: string; children: ReactNode; onClose: () => void; wide?: boolean }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`dialog${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <header>
          <h2>{title}</h2>
        </header>
        {children}
      </div>
    </div>
  );
}

export function Loading({ what = 'Loading' }: { what?: string }) {
  return <div className="empty" aria-busy="true">{what}…</div>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}
