'use client';

import { useRouter } from 'next/navigation';
import { createContext, ReactNode, useCallback, useContext, useEffect, useState } from 'react';
import { api, setSessionEndedHandler, tokens } from './api';

export interface Me {
  id: string;
  username: string;
  display_name: string;
  qualification: string | null;
  tenant_id: string;
  tenant_slug: string;
  tenant_name: string;
  tenant_settings: { offline_authorization?: boolean };
  branch_id: string | null;
  branch_code: string | null;
  branch_name: string | null;
  mode: 'cloud' | 'node';
  permissions: { permission: string; all_branches?: boolean; branch_ids?: string[] }[];
}

interface SessionValue {
  me: Me;
  can: (permission: string) => boolean;
  reload: () => Promise<void>;
}

const Ctx = createContext<SessionValue | null>(null);

export function useSession(): SessionValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useSession outside SessionProvider');
  return v;
}

/** Loads the signed-in user; sends to /login when there is no valid session. */
export function SessionProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);

  const reload = useCallback(async () => {
    setMe(await api<Me>('/auth/me'));
  }, []);

  useEffect(() => {
    setSessionEndedHandler((reason) => {
      try {
        sessionStorage.setItem('lims.notice', reason);
      } catch {
        /* ignore */
      }
      router.replace('/login/');
    });
    if (!tokens.get()) {
      router.replace('/login/');
      return;
    }
    reload().catch(() => router.replace('/login/'));
  }, [reload, router]);

  if (!me) return <div className="boot" aria-busy="true">Loading…</div>;
  const held = new Set(me.permissions.map((p) => p.permission));
  return <Ctx.Provider value={{ me, can: (p) => held.has(p), reload }}>{children}</Ctx.Provider>;
}
