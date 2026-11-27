'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { Loading } from '@/components/ui';
import { useSession } from '@/lib/session';

/** Sends each person to where their work starts. */
export default function Home() {
  const { can } = useSession();
  const router = useRouter();
  useEffect(() => {
    const start = can('result:authorize') ? '/signoff/' : can('result:enter') ? '/worklist/' : can('specimen:collect') && !can('patient:create') ? '/collect/' : can('patient:read') ? '/patients/' : '/sync/';
    router.replace(start);
  }, [can, router]);
  return <Loading />;
}
