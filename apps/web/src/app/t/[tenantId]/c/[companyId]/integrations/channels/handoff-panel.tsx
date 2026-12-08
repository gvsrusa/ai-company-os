'use client';

import { useActionState, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { handoffAction, type HandoffState } from './actions';
import { qrPath, secondsLeft } from './model';

/**
 * ADR-0232: continue on another device. The QR code and the link carry a short-lived opaque
 * code; opening it asks for ordinary sign-in, works once, only for you, and then shows this page.
 * Refreshing replaces the previous code. The expiry is announced when it happens, not every
 * second.
 */
export function HandoffPanel({ tenantId, companyId }: { tenantId: string; companyId: string }) {
  const [state, action, pending] = useActionState<HandoffState, FormData>(
    handoffAction.bind(null, tenantId, companyId),
    { state: 'idle' },
  );
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (state.state !== 'ready') return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [state]);
  const left = state.state === 'ready' ? secondsLeft(state.expiresAt, now) : 0;
  const expired = state.state === 'ready' && left === 0;
  const size = state.state === 'ready' ? state.cells.length + 8 : 0;
  return (
    <div className="grid gap-3 py-2">
      <form action={action}>
        <Button type="submit" variant="outline" disabled={pending}>
          {pending
            ? 'Creating code…'
            : state.state === 'ready'
              ? 'Refresh code'
              : 'Show sign-in code'}
        </Button>
      </form>
      {state.state === 'error' && (
        <p className="notice m-0" role="alert">
          {state.message}
        </p>
      )}
      {state.state === 'ready' && (
        <div className="grid gap-2 sm:grid-cols-[auto_1fr] sm:items-start sm:gap-4">
          {expired ? (
            <p className="text-muted-foreground m-0 text-sm">
              The code expired. Refresh it to show a new one.
            </p>
          ) : (
            <svg
              role="img"
              aria-label="QR code of the sign-in link shown beside it"
              viewBox={`0 0 ${size} ${size}`}
              // Dark modules on a light field in every theme: scanners read that polarity.
              className="size-44 bg-white text-black"
              shapeRendering="crispEdges"
            >
              <path d={qrPath(state.cells)} fill="currentColor" />
            </svg>
          )}
          <div className="grid gap-1 text-sm">
            <p className="m-0">
              Scan it with the other device, or open this link there. You sign in as yourself; the
              link works once and grants nothing to anyone else.
            </p>
            {!expired && (
              <a href={state.url} className="font-mono text-[13px] break-all">
                {state.url}
              </a>
            )}
            <p className="text-muted-foreground m-0" role="status">
              {expired
                ? 'Expired.'
                : `Expires at ${new Date(state.expiresAt).toLocaleTimeString()}.`}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
