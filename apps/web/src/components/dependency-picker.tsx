'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Combobox } from '@base-ui/react/combobox';
import { Search } from 'lucide-react';
import { addDependencyAction } from '@/app/work-actions';
import { dependencyCandidates, type DependencyCandidatePage } from '@/app/dependency-actions';
import { Button } from '@/components/ui/button';
import { StatusBadge } from './bits';
import { ActionForm } from './action-form';

type Candidate = DependencyCandidatePage['items'][number];

type Load =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'ready'; items: Candidate[]; nextCursor: string | null; more?: 'loading' | 'error' };

/**
 * Searchable, paged picker for what a task waits for (ADR-0100): any task of the task's company,
 * in any project, found by title words or an exact task id (debounced, server-side). Each result
 * names its project and state, so two tasks with one title read apart. Adding goes through the
 * existing dependency command, which re-checks company, state, duplicates and cycles.
 */
export function DependencyPicker({ tenantId, taskId }: { tenantId: string; taskId: string }) {
  const id = useId();
  const [q, setQ] = useState('');
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [selected, setSelected] = useState<Candidate | null>(null);
  const [retry, setRetry] = useState(0);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const seq = useRef(0);

  useEffect(() => {
    const n = ++seq.current;
    const timer = setTimeout(
      () => {
        dependencyCandidates(tenantId, taskId, q, null).then(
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
  }, [tenantId, taskId, q, retry]);

  const loadMore = useCallback(() => {
    if (load.state !== 'ready' || !load.nextCursor) return;
    const n = seq.current;
    const cur = load;
    setLoad({ ...cur, more: 'loading' });
    dependencyCandidates(tenantId, taskId, q, cur.nextCursor).then(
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
  }, [load, tenantId, taskId, q]);

  const items = load.state === 'ready' ? load.items : [];
  return (
    <div className="grid gap-4">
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
          <label htmlFor={`${id}-q`}>Find a task</label>
          <div className="flex items-center gap-2 rounded-md border px-2 focus-within:ring-2 focus-within:ring-ring">
            <Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            <Combobox.Input
              id={`${id}-q`}
              data-slot="picker-input"
              aria-describedby={`${id}-hint`}
              placeholder="Task title or task id"
              className="h-10 w-full min-w-0 bg-transparent outline-none placeholder:text-muted-foreground"
            />
          </div>
          <span className="help" id={`${id}-hint`}>
            Searches every project of this company. Use the arrow keys and Enter to choose.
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
                ? `No task this one can wait for matches “${q.trim()}”.`
                : 'No other task in this company can be added: it already waits for them, or they wait for it.'}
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
                className="grid cursor-pointer gap-0.5 px-3 py-2 data-highlighted:bg-muted data-selected:bg-muted"
              >
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="min-w-0 font-semibold break-words">{c.title}</span>
                  <StatusBadge status={c.state} />
                </span>
                <span className="text-sm break-words text-muted-foreground">
                  {c.sameProject ? `This project, ${c.projectName}` : `Project ${c.projectName}`}
                </span>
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
            Waits for: <span className="font-semibold">{selected.title}</span>{' '}
            <span className="text-muted-foreground">(project {selected.projectName})</span>
          </p>
          <ActionForm
            key={selected.id}
            id={`${id}-dep`}
            action={addDependencyAction.bind(null, tenantId, taskId)}
            idempotencyKey={key}
            submit="Add dependency"
            pending="Adding…"
            fields={[
              { kind: 'hidden', name: 'dependsOnTaskId', value: selected.id },
              { kind: 'text', name: 'reason', label: 'Why', required: true, maxLength: 500 },
            ]}
          />
        </div>
      ) : (
        <p className="m-0 text-muted-foreground" aria-live="polite">
          Choose a task to add it.
        </p>
      )}
    </div>
  );
}
