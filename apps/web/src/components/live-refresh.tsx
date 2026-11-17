'use client';

import { useEffect } from 'react';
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
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => router.refresh(), intervalMs);
    return () => clearInterval(t);
  }, [active, intervalMs, router]);
  return null;
}
