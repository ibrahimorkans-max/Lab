'use client';

import { ReactNode, Suspense } from 'react';
import { Shell } from '@/components/Shell';
import { Loading } from '@/components/ui';
import { SessionProvider } from '@/lib/session';

/** Everything behind sign-in. Pages read query strings, so they render inside Suspense. */
export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <SessionProvider>
      <Shell>
        <Suspense fallback={<Loading />}>{children}</Suspense>
      </Shell>
    </SessionProvider>
  );
}
