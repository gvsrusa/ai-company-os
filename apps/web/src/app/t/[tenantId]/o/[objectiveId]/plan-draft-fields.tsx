'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Mono } from '@/components/bits';
import { planRequirementCandidates, type PlanRequirementPage } from './plan-requirement-actions';
import { plannerPreview, type PlannerPreview } from './plan-preview-actions';

type Item = PlanRequirementPage['items'][number];
type Load =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'ready'; items: Item[]; nextCursor: string | null; more?: 'loading' | 'error' };

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** `for`: the project and planner the verdict describes. */
export type Verdict = { for: string } & (
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'ready'; preview: PlannerPreview }
);

/**
 * ADR-0148: the read-only verdict for the selected project and planner, with its remedy. Only
 * what the platform can establish is said: a pool-local credential is reported as unverified.
 * Also used by the Cowork composer (ADR-0217).
 */
export function PlannerVerdict({ id, verdict }: { id: string; verdict: Verdict }) {
  if (verdict.state === 'loading')
    return (
      <p id={id} className="m-0 text-muted-foreground" role="status">
        Checking whether this employee can plan…
      </p>
    );
  if (verdict.state === 'error')
    return (
      <p id={id} className="m-0" role="status">
        Could not check this employee right now ({verdict.message}). Drafting checks again.
      </p>
    );
  const v = verdict.preview;
  const where =
    v.execution === 'pool'
      ? `on the private worker pool ${v.workerPool?.name ?? ''}`.trim()
      : 'on the platform worker';
  const notes = v.routes.filter((r) => r.note !== null);
  return (
    <div id={id} className="grid gap-1" role="status">
      {v.eligible ? (
        <p className="m-0">Can plan now, {where}.</p>
      ) : (
        <p className="m-0 text-destructive">Cannot plan now: {v.blocking?.message}</p>
      )}
      {notes.length > 0 && (
        <ul className="m-0 grid list-none gap-0.5 p-0 text-muted-foreground">
          {notes.map((r) => (
            <li key={r.route} className="[overflow-wrap:anywhere]">
              <Mono>{r.route}</Mono>
              {r.state === 'skipped'
                ? ' (passed over)'
                : r.state === 'unavailable'
                  ? ' (unavailable)'
                  : ''}
              : {r.note}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * The plan form's project, planner and requirement picker (ADR-0108). Requirements are searched
 * by key or statement within the selected project only, page by page, among agreed ones; choosing
 * another project clears the selection, since keys are project-local. A failed read says so and
 * can be retried; it is never shown as "no requirements". The API checks every selection again
 * when the draft is created (a requirement can be superseded after it was chosen).
 */
export function PlanDraftFields({
  tenantId,
  objectiveId,
  projects,
  planners,
}: {
  tenantId: string;
  objectiveId: string;
  projects: { id: string; name: string }[];
  planners: { id: string; label: string }[];
}) {
  const id = useId();
  const [projectId, setProjectId] = useState(projects[0]?.id ?? '');
  const [q, setQ] = useState('');
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [selected, setSelected] = useState<Item[]>([]);
  const [retry, setRetry] = useState(0);
  const seq = useRef(0);
  const [agentId, setAgentId] = useState(planners[0]?.id ?? '');
  const [verdict, setVerdict] = useState<Verdict>({ for: '', state: 'loading' });
  const verdictSeq = useRef(0);
  const projectName = projects.find((p) => p.id === projectId)?.name ?? 'this project';

  useEffect(() => {
    if (!projectId) return;
    const n = ++seq.current;
    const timer = setTimeout(
      () => {
        planRequirementCandidates(tenantId, projectId, q, null).then(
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
              setLoad({ state: 'error', message: 'Requirements could not be read right now.' });
          },
        );
      },
      q ? 250 : 0,
    );
    return () => clearTimeout(timer);
  }, [tenantId, projectId, q, retry]);

  // ADR-0148: the verdict follows the selection; a response for an earlier one is dropped.
  // Each answer is kept with the selection it describes; any other selection reads as checking.
  const selection = `${projectId}:${agentId}`;
  useEffect(() => {
    if (!projectId || !agentId) return;
    const n = ++verdictSeq.current;
    const key = `${projectId}:${agentId}`;
    plannerPreview(tenantId, objectiveId, projectId, agentId).then(
      (r) => {
        if (n !== verdictSeq.current) return;
        setVerdict(
          r.ok
            ? { for: key, state: 'ready', preview: r.preview }
            : { for: key, state: 'error', message: r.message },
        );
      },
      () => {
        if (n === verdictSeq.current)
          setVerdict({ for: key, state: 'error', message: 'the check did not answer' });
      },
    );
  }, [tenantId, objectiveId, projectId, agentId]);
  const shown: Verdict = verdict.for === selection ? verdict : { for: selection, state: 'loading' };

  const loadMore = useCallback(() => {
    if (load.state !== 'ready' || !load.nextCursor) return;
    const n = seq.current;
    const cur = load;
    setLoad({ ...cur, more: 'loading' });
    planRequirementCandidates(tenantId, projectId, q, cur.nextCursor).then(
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
  }, [load, tenantId, projectId, q]);

  const toggle = (r: Item, on: boolean) =>
    setSelected((cur) =>
      on ? [...cur.filter((x) => x.id !== r.id), r] : cur.filter((x) => x.id !== r.id),
    );
  const items = load.state === 'ready' ? load.items : [];
  const term = q.trim();

  return (
    <>
      <div className="field">
        <label htmlFor={`${id}-project`}>Project</label>
        <select
          id={`${id}-project`}
          name="projectId"
          value={projectId}
          onChange={(e) => {
            setProjectId(e.target.value);
            // Keys are project-local: a requirement of another project cannot be planned here.
            setSelected([]);
            setQ('');
            setLoad({ state: 'loading' });
          }}
        >
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor={`${id}-agent`}>AI employee who plans</label>
        <select
          id={`${id}-agent`}
          name="agentId"
          value={agentId}
          aria-describedby={`${id}-verdict`}
          onChange={(e) => setAgentId(e.target.value)}
        >
          {planners.map((a) => (
            <option key={a.id} value={a.id}>
              {a.label}
            </option>
          ))}
        </select>
        <PlannerVerdict id={`${id}-verdict`} verdict={shown} />
      </div>
      <fieldset className="field grid gap-2">
        <legend>Agreed requirements to plan against (optional)</legend>
        {selected.map((r) => (
          <input key={r.id} type="hidden" name="requirementIds" value={r.id} />
        ))}
        <p className="m-0 text-muted-foreground" aria-live="polite">
          {selected.length === 0
            ? 'None selected.'
            : `${selected.length} selected: ${selected.map((r) => r.key).join(', ')}.`}
        </p>
        <div className="flex items-center gap-2 rounded-md border px-2 focus-within:ring-2 focus-within:ring-ring">
          <Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <input
            id={`${id}-q`}
            type="search"
            aria-label={`Find a requirement of ${projectName}`}
            aria-describedby={`${id}-hint`}
            placeholder="Key (REQ-12) or statement"
            value={q}
            maxLength={200}
            onChange={(e) => {
              setQ(e.target.value);
              setLoad({ state: 'loading' });
            }}
            onKeyDown={(e) => {
              // Enter searches as you type already; it must not submit the plan form.
              if (e.key === 'Enter') e.preventDefault();
            }}
            className="h-10 w-full min-w-0 border-0 bg-transparent outline-none placeholder:text-muted-foreground"
          />
        </div>
        <span className="help" id={`${id}-hint`}>
          Searches the agreed requirements of {projectName} only.
        </span>
        <div className="max-h-[min(40dvh,18rem)] overflow-y-auto rounded-md border">
          {load.state === 'error' ? (
            <div className="grid justify-items-start gap-2 px-3 py-4" role="alert">
              <p className="m-0">Requirements could not be loaded: {load.message}</p>
              <Button
                type="button"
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
              Loading requirements…
            </p>
          ) : items.length === 0 ? (
            <p className="m-0 px-3 py-4 text-muted-foreground" role="status">
              {term
                ? `No agreed requirement of ${projectName} matches “${term}”.`
                : `${projectName} has no agreed requirements yet.`}
            </p>
          ) : (
            <ul className="m-0 grid list-none divide-y p-0">
              {items.map((r) => {
                const on = selected.some((x) => x.id === r.id);
                return (
                  <li key={r.id}>
                    <label className="flex cursor-pointer items-start gap-2 px-3 py-2 [overflow-wrap:anywhere]">
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={on}
                        onChange={(e) => toggle(r, e.target.checked)}
                      />
                      <span>
                        <Mono>{r.key}</Mono> {clip(r.statement, 160)}
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
          {load.state === 'ready' && load.nextCursor && (
            <div className="flex flex-wrap items-center gap-2 border-t px-3 py-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={loadMore}
                disabled={load.more === 'loading'}
              >
                {load.more === 'loading' ? 'Loading…' : 'Show more'}
              </Button>
              {load.more === 'error' && (
                <span className="text-sm text-muted-foreground" role="alert">
                  Could not load more. Try again.
                </span>
              )}
            </div>
          )}
        </div>
      </fieldset>
    </>
  );
}
