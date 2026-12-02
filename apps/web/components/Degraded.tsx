'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { api, currentUserId, send } from '@/lib/api';
import { useSession } from '@/lib/session';
import { askPersistence, outbox, replay, storageStatus, workstation } from '@/lib/workstation';

/**
 * SYN-041/042 on every screen: a red bar while the branch server cannot be
 * reached, how much is waiting on this computer, storage warnings, and the
 * background work that keeps the local copies fresh and sends the queue.
 */
export function DegradedBar() {
  const { me, can } = useSession();
  const [down, setDown] = useState(workstation.degraded);
  const [waiting, setWaiting] = useState({ pending: 0, failed: 0 });
  const [pct, setPct] = useState(0);

  useEffect(() => {
    const refresh = async () => {
      const items = await outbox();
      setWaiting({ pending: items.filter((i) => i.state === 'pending').length, failed: items.filter((i) => i.state === 'failed').length });
      setDown(workstation.degraded);
    };
    const off = workstation.subscribe(() => void refresh());
    void refresh();
    return () => { off(); };
  }, []);

  // Storage: ask the browser to keep this site's data, and watch the quota.
  useEffect(() => {
    void askPersistence();
    const check = async () => setPct((await storageStatus()).pct);
    void check();
    const t = setInterval(check, 60_000);
    return () => clearInterval(t);
  }, []);

  // Send the queue whenever the server answers; check every 5 seconds while something waits.
  useEffect(() => {
    const tick = async () => {
      const user = currentUserId();
      if (!user || !(await outbox()).some((i) => i.state === 'pending' && i.user === user)) return;
      await replay(send, user);
    };
    const t = setInterval(() => void tick(), 5000);
    return () => clearInterval(t);
  }, []);

  // While online, keep the lists that Degraded mode works from up to date (they are cached as they load).
  useEffect(() => {
    if (me.mode !== 'node') return;
    const load = async () => {
      if (workstation.degraded) return;
      await api('/catalog').catch(() => undefined);
      if (can('specimen:collect')) await api('/specimens/to-collect').catch(() => undefined);
      if (can('result:enter')) {
        const w = await api<{ items: { order_id: string }[] }>('/worklist').catch(() => null);
        for (const id of [...new Set((w?.items ?? []).map((i) => i.order_id))].slice(0, 40)) await api(`/orders/${id}`).catch(() => undefined);
      }
    };
    void load();
    const t = setInterval(() => void load(), 120_000);
    return () => clearInterval(t);
  }, [me.mode, can]);

  // The app opens from this computer's copy when the server is down (secure origins only).
  useEffect(() => {
    if (me.mode === 'node' && 'serviceWorker' in navigator && window.isSecureContext) {
      navigator.serviceWorker.register('/app-sw.js', { scope: '/' }).catch(() => undefined);
    }
  }, [me.mode]);

  if (!down && !waiting.pending && !waiting.failed && pct < 80) return null;
  return (
    <div className={`degraded-bar ${down ? 'down' : waiting.failed ? 'attention' : 'info'}`} role="status">
      {down ? (
        <span><b>Branch server unreachable – Degraded mode.</b> Registration, collection and result entry are kept on this computer and sent when the server is back.</span>
      ) : waiting.pending ? <span>Sending what was saved on this computer…</span> : null}
      {(waiting.pending > 0 || waiting.failed > 0) && (
        <Link href="/sync/#this-computer">{waiting.pending} not saved to server{waiting.failed ? ` · ${waiting.failed} need attention` : ''}</Link>
      )}
      {pct >= 80 && <span><b>Storage {pct}% full.</b> {pct >= 95 ? 'New captures are blocked until the server is reachable.' : 'Reconnect soon.'}</span>}
    </div>
  );
}

/** SYN-041: the red "Not saved to server" badge for a record that is still only on this computer. */
export function NotSaved({ refId }: { refId: string }) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const check = async () => setOn((await outbox()).some((i) => i.ref === refId));
    void check();
    const off = workstation.subscribe(() => void check());
    return () => { off(); };
  }, [refId]);
  return on ? <span className="badge danger" title="Saved on this computer only; it is sent when the branch server is reachable">Not saved to server</span> : null;
}
