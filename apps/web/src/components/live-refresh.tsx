'use client';

import { useEffect, useTransition } from 'react';
import { useRouter } from 'next/navigation';

/** Re-fetches server data while a run is live. Stops as soon as the run ends. */
export function LiveRefresh({
  active,
  intervalMs = 2000,
}: {
  active: boolean;
  intervalMs?: number;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  useEffect(() => {
    if (!active || pending) return;
    let timer: number | undefined;
    function scheduleVisibleRefreshes() {
      window.clearInterval(timer);
      if (document.visibilityState !== 'visible') return;
      timer = window.setInterval(() => startTransition(() => router.refresh()), intervalMs);
    }
    scheduleVisibleRefreshes();
    document.addEventListener('visibilitychange', scheduleVisibleRefreshes);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', scheduleVisibleRefreshes);
    };
  }, [active, pending, intervalMs, router, startTransition]);
  return null;
}
