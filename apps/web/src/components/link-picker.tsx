'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Combobox } from '@base-ui/react/combobox';
import { Search } from 'lucide-react';
import { linkRequirementAction } from '@/app/work-actions';
import {
  requirementLinkCandidates,
  type LinkCandidatePage,
  type LinkCandidateType,
} from '@/app/requirement-link-actions';
import { Button } from '@/components/ui/button';
import { StatusBadge } from './bits';
import { ActionForm } from './action-form';

type Candidate = LinkCandidatePage['items'][number];

const TYPES: Record<LinkCandidateType, { label: string; plural: string; hint: string }> = {
  task: { label: 'Task', plural: 'tasks', hint: 'Task title' },
  pull_request: {
    label: 'Pull request',
    plural: 'pull requests',
    hint: 'PR number, branch, task title or commit prefix',
  },
  evidence: {
    label: 'Evidence',
    plural: 'evidence records',
    hint: 'Evidence type, origin or content hash prefix',
  },
  interface_version: {
    label: 'Interface version',
    plural: 'interface versions',
    hint: 'Interface or application name, version or digest prefix',
  },
  design_brief: { label: 'Design brief', plural: 'design briefs', hint: 'Brief title' },
};

type Load =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'ready'; items: Candidate[]; nextCursor: string | null; more?: 'loading' | 'error' };

/**
 * Searchable picker for linking a requirement: choose a record type, type to search the
 * requirement's project (debounced, server-side), pick a result with the arrow keys or the
 * pointer, then link it with the existing link action. Records already linked directly are
 * shown but cannot be picked; records the trace already reaches through a linked task say so.
 */
export function RequirementLinkPicker({
  tenantId,
  requirementId,
  initialType,
}: {
  tenantId: string;
  requirementId: string;
  initialType: LinkCandidateType;
}) {
  const id = useId();
  const [type, setType] = useState<LinkCandidateType>(initialType);
  const [q, setQ] = useState('');
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [selected, setSelected] = useState<Candidate | null>(null);
  const [retry, setRetry] = useState(0);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const seq = useRef(0);
  const meta = TYPES[type];

  useEffect(() => {
    const n = ++seq.current;
    const timer = setTimeout(
      () => {
        requirementLinkCandidates(tenantId, requirementId, type, q, null).then(
          (r) => {
            if (n !== seq.current) return;
            setLoad(
              r.ok
                ? { state: 'ready', items: r.page.items, nextCursor: r.page.nextCursor }
                : { state: 'error', message: r.message },
            );
          },
          () => {
            if (n === seq.current)
              setLoad({ state: 'error', message: 'Search is unavailable right now.' });
          },
        );
      },
      q ? 250 : 0,
    );
    return () => clearTimeout(timer);
  }, [tenantId, requirementId, type, q, retry]);

  const loadMore = useCallback(() => {
    if (load.state !== 'ready' || !load.nextCursor) return;
    const n = seq.current;
    const cur = load;
    setLoad({ ...cur, more: 'loading' });
    requirementLinkCandidates(tenantId, requirementId, type, q, cur.nextCursor).then(
      (r) => {
        if (n !== seq.current) return;
        setLoad(
          r.ok
            ? {
                state: 'ready',
                items: [...cur.items, ...r.page.items],
                nextCursor: r.page.nextCursor,
              }
            : { ...cur, more: 'error' },
        );
      },
      () => {
        if (n === seq.current) setLoad({ ...cur, more: 'error' });
      },
    );
  }, [load, tenantId, requirementId, type, q]);

  const items = load.state === 'ready' ? load.items : [];
  return (
    <div className="grid gap-4">
      <div className="field">
        <label htmlFor={`${id}-type`}>Record type</label>
        <select
          id={`${id}-type`}
          value={type}
          onChange={(e) => {
            setType(e.target.value as LinkCandidateType);
            setSelected(null);
            setLoad({ state: 'loading' });
          }}
        >
          {Object.entries(TYPES).map(([value, t]) => (
            <option key={value} value={value}>
              {t.label}
            </option>
          ))}
        </select>
      </div>
      <Combobox.Root
        items={items}
        filter={null}
        inline
        open
        autoHighlight
        inputValue={q}
        onInputValueChange={(v) => {
          setQ(v);
          setLoad({ state: 'loading' });
        }}
        value={selected}
        onValueChange={(c: Candidate | null) => {
          setSelected(c);
          // A new choice is a new request: a fresh idempotency key.
          setKey(crypto.randomUUID());
        }}
        itemToStringLabel={(c: Candidate) => c.title}
        isItemEqualToValue={(a: Candidate, b: Candidate) => a.id === b.id}
      >
        <div className="field">
          <label htmlFor={`${id}-q`}>Search</label>
          <div className="flex items-center gap-2 rounded-md border px-2 focus-within:ring-2 focus-within:ring-ring">
            <Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            <Combobox.Input
              id={`${id}-q`}
              data-slot="picker-input"
              aria-describedby={`${id}-hint`}
              placeholder={meta.hint}
              className="h-10 w-full min-w-0 bg-transparent outline-none placeholder:text-muted-foreground"
            />
          </div>
          <span className="help" id={`${id}-hint`}>
            Searches {meta.plural} in this requirement&rsquo;s project. Use the arrow keys and Enter
            to choose.
          </span>
        </div>
        <div className="max-h-[min(45dvh,22rem)] overflow-y-auto rounded-md border">
          {load.state === 'error' ? (
            <div className="grid justify-items-start gap-2 px-3 py-4" role="alert">
              <p className="m-0">Search failed: {load.message}</p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setLoad({ state: 'loading' });
                  setRetry((x) => x + 1);
                }}
              >
                Try again
              </Button>
            </div>
          ) : load.state === 'loading' ? (
            <p className="m-0 px-3 py-4 text-muted-foreground" role="status">
              Searching…
            </p>
          ) : items.length === 0 ? (
            <p className="m-0 px-3 py-4 text-muted-foreground" role="status">
              {q.trim()
                ? `No ${meta.plural} in this project match “${q.trim()}”.`
                : `No ${meta.plural} in this project yet.`}
            </p>
          ) : (
            <p className="sr-only" role="status">
              {items.length}
              {load.nextCursor ? ' or more' : ''} results
            </p>
          )}
          {/* Always mounted: the search box refers to it (aria-controls) even with no results. */}
          <Combobox.List className="divide-y" hidden={items.length === 0}>
            {(c: Candidate) => (
              <Combobox.Item
                key={c.id}
                value={c}
                disabled={c.linkId !== null}
                className="grid cursor-pointer gap-0.5 px-3 py-2 data-disabled:cursor-default data-disabled:opacity-70 data-highlighted:bg-muted data-selected:bg-muted"
              >
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="min-w-0 font-semibold break-words">{c.title}</span>
                  {c.status && <StatusBadge status={c.status} />}
                  {c.linkId ? (
                    <span className="text-sm text-muted-foreground">Linked</span>
                  ) : c.inherited ? (
                    <span className="text-sm text-muted-foreground">
                      Already in the trace through linked work
                    </span>
                  ) : null}
                </span>
                {c.detail && (
                  <span className="text-sm break-words text-muted-foreground">{c.detail}</span>
                )}
              </Combobox.Item>
            )}
          </Combobox.List>
          {load.state === 'ready' && load.nextCursor && (
            <div className="border-t px-3 py-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={loadMore}
                disabled={load.more === 'loading'}
              >
                {load.more === 'loading' ? 'Loading…' : 'Show more'}
              </Button>
              {load.more === 'error' && (
                <span className="ml-2 text-sm text-muted-foreground" role="alert">
                  Could not load more. Try again.
                </span>
              )}
            </div>
          )}
        </div>
      </Combobox.Root>
      {selected ? (
        <div className="grid gap-2">
          <p className="m-0" aria-live="polite">
            Selected: <span className="font-semibold">{selected.title}</span>
          </p>
          <ActionForm
            key={selected.id}
            id={`${id}-link`}
            action={linkRequirementAction.bind(null, tenantId, requirementId, selected.subjectType)}
            idempotencyKey={key}
            submit={`Link ${meta.label.toLowerCase()}`}
            pending="Linking…"
            fields={[{ kind: 'hidden', name: 'subjectId', value: selected.id }]}
          />
        </div>
      ) : (
        <p className="m-0 text-muted-foreground" aria-live="polite">
          Choose a result to link it.
        </p>
      )}
    </div>
  );
}
