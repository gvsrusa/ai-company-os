'use client';

import { useRouter } from 'next/navigation';
import { useRef, useState, useTransition } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { move } from './model';
import { saveRouteOrderAction } from './actions';

/**
 * One employee's route order with keyboard Move up / Move down buttons (Cowork 07a). Changes stay
 * an unsaved draft until saved against the version the page showed. If the employee changed
 * meanwhile, nothing is saved: the draft is kept beside the current order so the person decides.
 */
export function RouteOrder({
  tenantId,
  companyId,
  agentId,
  agentName,
  version,
  routes,
  allowed,
  ordered,
  canEdit,
}: {
  tenantId: string;
  companyId: string;
  agentId: string;
  agentName: string;
  version: number;
  routes: string[];
  allowed: string[];
  ordered: boolean;
  canEdit: boolean;
}) {
  const router = useRouter();
  const [draft, setDraft] = useState(routes);
  const [base, setBase] = useState({ version, routes });
  const [stale, setStale] = useState<{ version: number; routes: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const list = useRef<HTMLOListElement>(null);
  const dirty = draft.join('\n') !== base.routes.join('\n');

  const shift = (i: number, by: -1 | 1) => {
    setDraft((d) => move(d, i, by));
    setSaved(null);
    // Keep focus on the moved route's same button so repeated presses keep moving it.
    requestAnimationFrame(() => {
      const target = list.current?.querySelector<HTMLButtonElement>(
        `[data-route-index="${i + by}"][data-dir="${by < 0 ? 'up' : 'down'}"]`,
      );
      if (target && !target.disabled) target.focus();
      else
        list.current
          ?.querySelector<HTMLButtonElement>(
            `[data-route-index="${i + by}"][data-dir="${by < 0 ? 'down' : 'up'}"]`,
          )
          ?.focus();
    });
  };
  const save = () =>
    start(async () => {
      setError(null);
      const r = await saveRouteOrderAction(tenantId, companyId, agentId, base.version, draft);
      if (r.ok) {
        setBase({ version: r.version, routes: r.routes });
        setDraft(r.routes);
        setStale(null);
        setSaved(`Saved ${agentName}’s route order (version ${r.version}).`);
        router.refresh();
      } else if (r.stale) {
        setStale({ version: r.version, routes: r.routes });
        setError(r.error);
      } else setError(r.error);
    });
  const adoptCurrent = () => {
    if (!stale) return;
    setBase(stale);
    setStale(null);
    setError(null);
    router.refresh();
  };

  return (
    <div className="grid gap-2">
      <ol ref={list} className="m-0 list-none p-0" aria-label={`${agentName}’s routes, in order`}>
        {draft.map((r, i) => {
          const ok = allowed.includes(r);
          return (
            <li
              key={r}
              className="grid grid-cols-[1.5rem_minmax(0,1fr)_auto] items-center gap-2.5 border-b py-2 last:border-b-0 max-lg:grid-cols-[1.25rem_minmax(0,1fr)]"
            >
              <span className="font-mono text-[12.5px] text-muted-foreground tabular-nums">
                {i + 1}
              </span>
              <span className="min-w-0">
                <span className="block font-mono text-[12.5px] break-all">{r}</span>
                <span className="block text-[13px] text-muted-foreground">
                  {ok
                    ? i === 0
                      ? 'Preferred, allowed'
                      : 'Fallback, allowed'
                    : 'Not allowed by the policy, so it is skipped'}
                </span>
              </span>
              {canEdit && (
                <span className="flex gap-1 max-lg:col-start-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-route-index={i}
                    data-dir="up"
                    disabled={i === 0 || pending}
                    onClick={() => shift(i, -1)}
                    aria-label={`Move ${r} up`}
                  >
                    <ChevronUp aria-hidden="true" />
                    Up
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-route-index={i}
                    data-dir="down"
                    disabled={i === draft.length - 1 || pending}
                    onClick={() => shift(i, 1)}
                    aria-label={`Move ${r} down`}
                  >
                    <ChevronDown aria-hidden="true" />
                    Down
                  </Button>
                </span>
              )}
            </li>
          );
        })}
      </ol>
      {!ordered && (
        <p className="m-0 text-[13px] text-muted-foreground">
          The policy uses observed routing: allowed routes are ranked by measured success, latency
          and cost, so this order is a tie-breaker, not the order tried.
        </p>
      )}
      <div role="status" aria-live="polite" className="empty:hidden">
        {saved && !dirty ? <p className="m-0 text-[13px]">{saved}</p> : null}
      </div>
      {error && (
        <div className="notice error" role="alert">
          <p className="m-0">{error}</p>
          {stale && (
            <p className="m-0 mt-1 text-[13px]">
              Current order (version {stale.version}):{' '}
              <span className="font-mono break-all">{stale.routes.join(', ')}</span>
            </p>
          )}
        </div>
      )}
      {canEdit && dirty && (
        <p className="notice m-0" role="note">
          Unsaved.{' '}
          {draft[0] !== base.routes[0]
            ? `${draft[0]} would become the preferred route.`
            : 'The fallback order changed.'}
          {!allowed.includes(draft[0] ?? '') && ordered
            ? ' The preferred route is not allowed by the policy, so ordered routing would give this employee no route.'
            : ''}
        </p>
      )}
      {canEdit && (dirty || stale) && (
        <div className="flex flex-wrap gap-2">
          {stale ? (
            <>
              <Button type="button" variant="outline" size="lg" onClick={adoptCurrent}>
                Keep my order on version {stale.version}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="lg"
                onClick={() => {
                  setDraft(stale.routes);
                  adoptCurrent();
                }}
              >
                Discard mine
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="outline" size="lg" onClick={save} disabled={pending}>
                {pending ? 'Saving…' : 'Save route order'}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="lg"
                onClick={() => {
                  setDraft(base.routes);
                  setError(null);
                }}
                disabled={pending}
              >
                Discard
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
