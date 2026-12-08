'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useRef, useState, useTransition } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { move } from './model';
import { saveOrderAction } from './actions';

export interface OrderRow {
  id: string;
  name: string;
  line: string;
  href: string;
  badge: string;
}

/**
 * The company's picker order (Cowork 05b, ADR-0222) with keyboard Move up / Move down buttons.
 * Changes stay an unsaved draft until saved against the order revision the page showed. If the
 * order or the set of employees changed meanwhile, nothing moves: the current order is shown
 * beside the draft so the person decides.
 */
export function AssistantOrder({
  tenantId,
  companyId,
  revision,
  rows,
  canEdit,
}: {
  tenantId: string;
  companyId: string;
  revision: number;
  rows: OrderRow[];
  canEdit: boolean;
}) {
  const router = useRouter();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const initial = rows.map((r) => r.id);
  const [draft, setDraft] = useState(initial);
  const [base, setBase] = useState({ revision, ids: initial });
  const [stale, setStale] = useState<{ revision: number; ids: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const list = useRef<HTMLOListElement>(null);
  const dirty = draft.join() !== base.ids.join();
  const nameOf = (id: string) => byId.get(id)?.name ?? 'An employee added since';

  const shift = (i: number, by: -1 | 1) => {
    setDraft((d) => move(d, i, by));
    setSaved(null);
    requestAnimationFrame(() => {
      const q = (dir: string) =>
        list.current?.querySelector<HTMLButtonElement>(
          `[data-index="${i + by}"][data-dir="${dir}"]`,
        );
      const same = q(by < 0 ? 'up' : 'down');
      (same && !same.disabled ? same : q(by < 0 ? 'down' : 'up'))?.focus();
    });
  };
  const save = () =>
    start(async () => {
      setError(null);
      const r = await saveOrderAction(tenantId, companyId, base.revision, draft);
      if (r.ok) {
        setBase({ revision: r.revision, ids: r.agentIds });
        setDraft(r.agentIds);
        setStale(null);
        setSaved(`Saved the picker order (revision ${r.revision}).`);
        router.refresh();
      } else {
        setError(r.error);
        if (r.stale && r.revision !== undefined && r.agentIds)
          setStale({ revision: r.revision, ids: r.agentIds });
      }
    });

  return (
    <div className="grid gap-2">
      <ol
        ref={list}
        className="m-0 list-none p-0"
        aria-label="Installed assistants, in picker order"
      >
        {draft.map((id, i) => {
          const row = byId.get(id);
          return (
            <li
              key={id}
              className="grid grid-cols-[1.5rem_minmax(0,1fr)_auto] items-center gap-2.5 border-b py-2 last:border-b-0 max-lg:grid-cols-[1.25rem_minmax(0,1fr)]"
            >
              <span className="font-mono text-[12.5px] text-muted-foreground tabular-nums">
                {i + 1}
              </span>
              <span className="min-w-0">
                {row ? (
                  <Link className="inbox-title break-words" href={row.href}>
                    {row.name}
                  </Link>
                ) : (
                  <span className="inbox-title">{nameOf(id)}</span>
                )}
                <span className="block text-[13px] break-words text-muted-foreground">
                  {row?.line} · {row?.badge}
                </span>
              </span>
              {canEdit && (
                <span className="flex gap-1 max-lg:col-start-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-index={i}
                    data-dir="up"
                    disabled={i === 0 || pending || !!stale}
                    onClick={() => shift(i, -1)}
                    aria-label={`Move ${nameOf(id)} up`}
                  >
                    <ChevronUp aria-hidden="true" />
                    Up
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-index={i}
                    data-dir="down"
                    disabled={i === draft.length - 1 || pending || !!stale}
                    onClick={() => shift(i, 1)}
                    aria-label={`Move ${nameOf(id)} down`}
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
      <div role="status" aria-live="polite" className="empty:hidden">
        {saved && !dirty ? <p className="m-0 text-[13px]">{saved}</p> : null}
      </div>
      {error && (
        <div className="notice error" role="alert">
          <p className="m-0">{error}</p>
          {stale && (
            <p className="m-0 mt-1 text-[13px] [overflow-wrap:anywhere]">
              Current order (revision {stale.revision}): {stale.ids.map(nameOf).join(', ')}
            </p>
          )}
        </div>
      )}
      {canEdit && dirty && !stale && (
        <p className="notice m-0" role="note">
          Unsaved. {nameOf(draft[0] ?? '')} would be offered first. Order changes nothing about
          access.
        </p>
      )}
      {canEdit && (dirty || stale) && (
        <div className="flex flex-wrap gap-2">
          {stale ? (
            <Button
              type="button"
              variant="outline"
              size="lg"
              onClick={() => {
                setBase(stale);
                setDraft(stale.ids);
                setStale(null);
                setError(null);
                router.refresh();
              }}
            >
              Start from the current order
            </Button>
          ) : (
            <>
              <Button type="button" variant="outline" size="lg" onClick={save} disabled={pending}>
                {pending ? 'Saving…' : 'Save order'}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="lg"
                onClick={() => {
                  setDraft(base.ids);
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
