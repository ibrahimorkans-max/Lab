'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { FormEvent, ReactNode, useEffect, useState } from 'react';
import { api, logout, NetworkError } from '@/lib/api';
import { relative } from '@/lib/format';
import { useSession } from '@/lib/session';
import { DegradedBar } from './Degraded';
import { ReauthDialog } from './ReauthDialog';

interface NavItem {
  href: string;
  label: string;
  permission: string;
  /** Only where this server can do it (clinical work happens on the branch server). */
  mode?: 'node' | 'cloud';
}

const NAV: { group: string; items: NavItem[] }[] = [
  {
    group: 'Front desk',
    items: [
      { href: '/patients/', label: 'Patients', permission: 'patient:read' },
      { href: '/collect/', label: 'Collection', permission: 'specimen:collect', mode: 'node' },
      { href: '/appointments/', label: 'Appointments', permission: 'appointment:read', mode: 'node' },
      { href: '/billing/', label: 'Billing', permission: 'billing:read' },
      { href: '/cash/', label: 'Cash drawer', permission: 'billing:collect', mode: 'node' },
    ],
  },
  {
    group: 'Laboratory',
    items: [
      { href: '/receive/', label: 'Reception', permission: 'specimen:receive', mode: 'node' },
      { href: '/worklist/', label: 'Worklist', permission: 'result:read' },
      { href: '/signoff/', label: 'Sign-off', permission: 'result:authorize' },
      { href: '/criticals/', label: 'Critical values', permission: 'result:read' },
    ],
  },
  {
    group: 'Administration',
    items: [
      { href: '/admin/users/', label: 'Users', permission: 'user:read' },
      { href: '/admin/roles/', label: 'Roles', permission: 'user:read' },
      { href: '/admin/branches/', label: 'Branches', permission: 'branch:read' },
      { href: '/admin/catalog/', label: 'Test catalog', permission: 'catalog:read' },
      { href: '/admin/letterhead/', label: 'Report letterhead', permission: 'tenant:read' },
      { href: '/admin/settings/', label: 'Lab settings', permission: 'tenant:read' },
      { href: '/audit/', label: 'Audit log', permission: 'audit:read' },
    ],
  },
  {
    group: 'System',
    items: [
      { href: '/inventory/', label: 'Inventory', permission: 'inventory:read' },
      { href: '/instruments/', label: 'Instruments', permission: 'result:read', mode: 'node' },
      { href: '/messages/', label: 'Messages', permission: 'notification:read' },
      { href: '/sync/', label: 'Sync Center', permission: '' },
    ],
  },
];

export function Shell({ children }: { children: ReactNode }) {
  const { me, can } = useSession();
  const path = usePathname();
  const router = useRouter();
  const [q, setQ] = useState('');
  const [criticals, setCriticals] = useState(0);

  useEffect(() => {
    if (!can('result:read')) return;
    const load = () => api<{ items: unknown[] }>('/criticals').then((r) => setCriticals(r.items.length)).catch(() => {});
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [can]);

  const search = (e: FormEvent) => {
    e.preventDefault();
    if (q.trim().length >= 2) router.push(`/patients/?q=${encodeURIComponent(q.trim())}`);
  };

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <strong>{me.tenant_name}</strong>
          <span>{me.mode === 'node' ? `${me.branch_name ?? 'Branch'} · branch server` : 'Cloud'}</span>
        </div>
        <nav className="nav" aria-label="Main">
          {NAV.map((g) => {
            const items = g.items.filter((i) => (!i.permission || can(i.permission)) && (!i.mode || i.mode === me.mode));
            if (!items.length) return null;
            return (
              <div key={g.group}>
                <div className="group">{g.group}</div>
                {items.map((i) => (
                  <Link key={i.href} href={i.href} aria-current={path?.startsWith(i.href) ? 'page' : undefined}>
                    {i.label}
                    {i.href === '/criticals/' && criticals > 0 && <span className="count" aria-label={`${criticals} open`}>{criticals}</span>}
                  </Link>
                ))}
              </div>
            );
          })}
        </nav>
        <div className="sidebar-foot">
          <div><strong>{me.display_name}</strong></div>
          <div className="muted">{me.username}</div>
          <button
            className="small"
            onClick={async () => {
              await logout();
              router.replace('/login/');
            }}
          >
            Sign out
          </button>
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <form onSubmit={search} role="search">
            <label className="sr-only" htmlFor="global-search">Find patient</label>
            <input id="global-search" placeholder="Find patient by name, MRN, phone or ID  ( / )" value={q} onChange={(e) => setQ(e.target.value)} />
          </form>
          <Connection />
        </header>
        <DegradedBar />
        <main className="content">{children}</main>
      </div>
      <ReauthDialog />
      <SlashToSearch />
    </div>
  );
}

interface SyncStatus {
  mode: 'node' | 'cloud';
  connection?: 'online' | 'syncing' | 'offline' | 'sync_error' | 'not_registered';
  last_success_at?: string | null;
  outbox?: { pending: number; rejected: number; conflict: number };
  open_conflicts?: number;
}

/** UI-000: Online / Syncing / Offline – saving locally / Sync error, with the last successful sync. */
function Connection() {
  const [s, setS] = useState<SyncStatus | null>(null);
  const [unreachable, setUnreachable] = useState(false);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const status = await api<SyncStatus>('/sync/status');
        if (alive) {
          setS(status);
          setUnreachable(false);
        }
      } catch (e) {
        if (alive && e instanceof NetworkError) setUnreachable(true);
      }
    };
    load();
    const t = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  let cls = 'cloud';
  let label = 'Cloud';
  let detail = '';
  if (unreachable) {
    cls = 'error';
    label = 'Server unreachable';
    detail = 'Changes cannot be saved';
  } else if (s?.mode === 'node') {
    const pending = s.outbox?.pending ?? 0;
    switch (s.connection) {
      case 'online': cls = 'online'; label = 'Online'; break;
      case 'syncing': cls = 'syncing'; label = `Syncing (${pending})`; break;
      case 'sync_error': cls = 'error'; label = `Sync error${pending ? ` (${pending})` : ''}`; break;
      case 'not_registered': cls = 'error'; label = 'Not registered'; break;
      default: cls = 'offline'; label = `Offline – saving locally${pending ? ` (${pending})` : ''}`;
    }
    detail = `Last sync ${relative(s.last_success_at)}`;
  }
  return (
    <Link href="/sync/" className={`conn ${cls}`} aria-live="polite" title="Open Sync Center">
      <span className="dot" aria-hidden="true" />
      {label}
      {detail && <small>{detail}</small>}
    </Link>
  );
}

/** Keyboard: "/" jumps to patient search from anywhere. */
function SlashToSearch() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName)) {
        e.preventDefault();
        document.getElementById('global-search')?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return null;
}
