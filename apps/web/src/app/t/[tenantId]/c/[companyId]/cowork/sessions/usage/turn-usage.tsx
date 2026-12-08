'use client';

import { useEffect, useState } from 'react';
import { contextPercent, type TurnUsage } from '@aicos/contracts';
import { turnUsageAction } from './actions';
import {
  attemptAmount,
  attemptSay,
  attemptTokens,
  contextSay,
  costParts,
  shouldFollow,
  tokensSay,
} from './model';

const POLL_MS = 3000;

const stamp = (iso: string) => (
  <time dateTime={iso} className="tabular-nums">
    {new Date(iso).toLocaleTimeString()}
  </time>
);

/**
 * Cowork 08c: a compact, timestamped gauge of the active turn's observed context and cost, with
 * a per-route breakdown on demand. It follows the turn while it is live (or a hold is open) and
 * keeps the last authorized observation while reconnecting; once access is lost it clears what it
 * showed. Every figure comes from the API's ledger projection; unknown values say so.
 */
export function TurnUsageGauge({
  tenantId,
  sessionId,
  turnId,
}: {
  tenantId: string;
  sessionId: string;
  turnId: string;
}) {
  const [usage, setUsage] = useState<TurnUsage | null>(null);
  const [state, setState] = useState<'loading' | 'ok' | 'reconnecting' | 'gone' | 'error'>(
    'loading',
  );

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const r = await turnUsageAction(tenantId, sessionId, turnId).catch(() => null);
      if (stop) return;
      if (r?.ok) {
        setUsage(r.data);
        if (r.data.result === 'unavailable') {
          setState('gone');
          return;
        }
        setState('ok');
        if (shouldFollow(r.data)) timer = setTimeout(load, POLL_MS);
        return;
      }
      if (r && (r.status === 404 || r.status === 403)) {
        // Access lost: protected figures are cleared, not left on screen.
        setUsage(null);
        setState('gone');
        return;
      }
      setState((s) => (s === 'loading' ? 'error' : 'reconnecting'));
      timer = setTimeout(load, POLL_MS * 2);
    };
    void load();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [tenantId, sessionId, turnId]);

  const id = `usage-${turnId}`;
  const shown = usage && usage.result === 'observed' ? usage : null;
  const pct = shown ? contextPercent(shown.context) : null;
  const tokens = shown ? tokensSay(shown) : null;

  return (
    <section
      aria-labelledby={id}
      className="grid gap-1 rounded-md border p-2 text-sm [overflow-wrap:anywhere]"
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 id={id} className="m-0 text-xs font-semibold">
          Context and cost of the latest run
        </h3>
        {shown?.observedAt && (
          <span className="text-xs text-muted-foreground">As of {stamp(shown.observedAt)}</span>
        )}
      </div>
      {state === 'loading' && (
        <p className="m-0 text-xs text-muted-foreground" role="status">
          Reading usage…
        </p>
      )}
      {state === 'error' && (
        <p className="notice error m-0" role="status">
          Usage could not be read. Trying again…
        </p>
      )}
      {state === 'gone' && (
        <p className="notice m-0" role="status">
          You can no longer see this run; its usage is not shown.
        </p>
      )}
      {state === 'reconnecting' && shown && (
        <p className="m-0 text-xs text-muted-foreground" role="status">
          Reconnecting… showing the observation from{' '}
          {shown.observedAt ? stamp(shown.observedAt) : 'before'}.
        </p>
      )}
      {shown && (
        <>
          <p className="m-0">
            <span className="font-medium">Context:</span> {contextSay(shown)}
            {shown.context && (
              <span className="text-xs text-muted-foreground">
                {' '}
                · call {shown.context.callId} on{' '}
                <span className="font-mono">{shown.context.route}</span>
              </span>
            )}
          </p>
          {pct !== null && shown.context?.limitTokens && (
            <meter
              className="w-full"
              min={0}
              max={shown.context.limitTokens}
              value={Math.min(shown.context.occupiedTokens, shown.context.limitTokens)}
              aria-label={`Context occupied: ${pct}% of the declared limit`}
            />
          )}
          <p className="m-0">
            {costParts(shown).map((c, i) => (
              <span key={c.label}>
                {i > 0 && ' · '}
                <span className="font-medium">{c.label}:</span> {c.value}
                {c.note && <span className="text-xs text-muted-foreground"> ({c.note})</span>}
              </span>
            ))}
          </p>
          {tokens && <p className="m-0 text-xs text-muted-foreground">Tokens: {tokens}</p>}
          {shown.calls.length > 0 && (
            <details>
              <summary className="cursor-pointer text-xs">
                Routes per call ({shown.calls.length} {shown.calls.length === 1 ? 'call' : 'calls'})
              </summary>
              <div className="max-h-[40vh] overflow-auto">
                <table className="w-full text-xs">
                  <caption className="sr-only">
                    Each model call of this run, every provider attempt in order, the route that
                    served it and what was reserved, settled or left uncertain.
                  </caption>
                  <thead>
                    <tr className="border-b text-left">
                      <th scope="col" className="py-1 pr-3 font-medium">
                        Call
                      </th>
                      <th scope="col" className="py-1 pr-3 font-medium">
                        Route
                      </th>
                      <th scope="col" className="py-1 pr-3 font-medium">
                        Outcome
                      </th>
                      <th scope="col" className="py-1 pr-3 font-medium">
                        Tokens
                      </th>
                      <th scope="col" className="py-1 pr-3 font-medium">
                        Amount
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.calls.flatMap((c) =>
                      c.attempts.map((a) => (
                        <tr key={`${c.callId}:${a.sequence}`} className="border-b align-top">
                          <td className="py-1 pr-3 tabular-nums">
                            {c.callId}.{a.sequence}
                          </td>
                          <td className="py-1 pr-3 font-mono">
                            {a.route}
                            {c.fellBack && a.route === c.servedRoute && (
                              <span className="block font-sans text-muted-foreground">
                                fallback that served the call
                              </span>
                            )}
                          </td>
                          <td className="py-1 pr-3">{attemptSay(a)}</td>
                          <td className="py-1 pr-3 tabular-nums">{attemptTokens(a)}</td>
                          <td className="py-1 pr-3 tabular-nums">{attemptAmount(a)}</td>
                        </tr>
                      )),
                    )}
                  </tbody>
                </table>
              </div>
              {shown.truncated && (
                <p className="m-0 text-xs text-muted-foreground">
                  Only the first attempts are listed; the totals above cover all of them.
                </p>
              )}
            </details>
          )}
        </>
      )}
    </section>
  );
}
