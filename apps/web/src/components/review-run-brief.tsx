'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Mono } from '@/components/bits';
import { when } from '@/components/chrome';
import { Button } from '@/components/ui/button';
import { briefChangeText } from '@/components/run-brief-text';
import type { ReviewRunBriefResult } from '@/app/run-brief-actions';

type Loader = (runId: string) => Promise<ReviewRunBriefResult>;

/**
 * "Brief used by this run" inside a review decision form (ADR-0113). It follows the form's run
 * select: what is shown is always looked up by the run selected now, so a slow answer for a run
 * selected earlier is kept for that run and can never replace the one on screen. It tells apart
 * no specific run, a brief never captured and a comparison that could not be read, and keeps the
 * task's current criteria in view as the ones the decision is about. Task text, criteria and
 * requirement statements are rendered as plain text.
 */
export function ReviewRunBrief({
  tenantId,
  field,
  initialRunId,
  initial,
  load,
  currentCriteria,
  currentLabel,
}: {
  tenantId: string;
  /** Name of the form's run select. */
  field: string;
  initialRunId: string;
  /** The default run's result, read with the page (none: loaded on mount). */
  initial: ReviewRunBriefResult | null;
  load: Loader;
  currentCriteria: readonly string[];
  currentLabel: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState(initialRunId);
  const [results, setResults] = useState<Record<string, ReviewRunBriefResult>>(
    initial && initialRunId ? { [initialRunId]: initial } : {},
  );
  const asked = useRef(new Set<string>(initial && initialRunId ? [initialRunId] : []));

  const fetchFor = useCallback(
    (runId: string) => {
      if (!runId || asked.current.has(runId)) return;
      asked.current.add(runId);
      load(runId)
        .catch((): ReviewRunBriefResult => ({ kind: 'unavailable' }))
        // Stored under the run it was asked for: never under whichever run is selected now.
        .then((r) => setResults((prev) => ({ ...prev, [runId]: r })));
    },
    [load],
  );

  useEffect(() => {
    const form = ref.current?.closest('form');
    if (!form) return;
    const read = () => {
      const el = form.elements.namedItem(field);
      const v = el instanceof HTMLSelectElement ? el.value : '';
      setSelected(v);
      fetchFor(v);
    };
    read();
    const onChange = (e: Event) => {
      if (e.target instanceof HTMLSelectElement && e.target.name === field) read();
    };
    // A form reset puts the select back to its default without a change event.
    const onReset = () => setTimeout(read, 0);
    form.addEventListener('change', onChange);
    form.addEventListener('reset', onReset);
    return () => {
      form.removeEventListener('change', onChange);
      form.removeEventListener('reset', onReset);
    };
  }, [field, fetchFor]);

  const retry = () => {
    asked.current.delete(selected);
    setResults((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => k !== selected)));
    fetchFor(selected);
  };

  const result = selected ? results[selected] : undefined;
  const brief = result?.kind === 'brief' ? result.brief : null;
  const pinned = brief?.brief ?? null;
  const changed = brief ? briefChangeText(brief.changes) : '';

  return (
    <div ref={ref} className="field" data-run-brief-for={selected || 'none'}>
      <section aria-labelledby={`${field}-brief-h`} className="grid gap-2 border-y py-3">
        <h3 id={`${field}-brief-h`} className="m-0 text-sm font-semibold">
          Brief used by this run
        </h3>
        <div aria-live="polite" className="grid gap-2">
          {!selected ? (
            <p className="m-0 text-muted-foreground" data-brief-state="none">
              No specific run selected, so no run’s brief is compared. Judge the work against the
              current criteria below.
            </p>
          ) : !result ? (
            <p className="m-0 text-muted-foreground" data-brief-state="loading">
              Loading the brief this run was queued with…
            </p>
          ) : result.kind === 'unavailable' ? (
            <div className="grid gap-2" data-brief-state="unavailable">
              <p className="m-0 text-muted-foreground">
                The brief of this run could not be loaded, so whether the task changed since it was
                queued is not known.
              </p>
              <div>
                <Button type="button" variant="outline" size="sm" onClick={retry}>
                  Try again
                </Button>
              </div>
            </div>
          ) : !pinned ? (
            <p className="m-0 text-muted-foreground" data-brief-state="not-captured">
              Not captured: this run was queued before briefs were fixed per run, so it read the
              task as it was when it started, without its linked requirements. Check its work
              against the current criteria below.{' '}
              <Link href={`/t/${tenantId}/run/${selected}`}>Open the run</Link>
            </p>
          ) : (
            <div className="grid gap-2" data-brief-state="captured">
              {changed ? (
                <p className="m-0 text-warning" role="note" data-brief-changed="yes">
                  Changed since this run was queued: {changed}.
                </p>
              ) : (
                <p className="m-0 text-muted-foreground" data-brief-changed="no">
                  The task has not changed since this run was queued
                  {brief?.capturedAt && (
                    <>
                      {' '}
                      <span className="tabular-nums">{when(brief.capturedAt)}</span>
                    </>
                  )}
                  .
                </p>
              )}
              <div>
                <p className="m-0 text-muted-foreground">Criteria this run was given</p>
                {pinned.acceptanceCriteria.length ? (
                  <ol className="m-0 list-decimal pl-5 [overflow-wrap:anywhere]">
                    {pinned.acceptanceCriteria.map((c, i) => (
                      <li key={i}>{c}</li>
                    ))}
                  </ol>
                ) : (
                  <p className="m-0">None recorded</p>
                )}
              </div>
              {pinned.requirements.length > 0 && (
                <div>
                  <p className="m-0 text-muted-foreground">Requirements this run was given</p>
                  <ul className="m-0 grid list-none gap-1 p-0 [overflow-wrap:anywhere]">
                    {pinned.requirements.map((r) => (
                      <li key={r.id}>
                        <Mono>{r.key}</Mono>{' '}
                        <span className="text-muted-foreground">v{r.version}</span>: {r.statement}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <p className="m-0">
                <Link href={`/t/${tenantId}/run/${selected}#brief-h`}>
                  See the full brief in the run
                </Link>
              </p>
            </div>
          )}
        </div>
        <div className="border-t pt-2">
          <p className="m-0 text-muted-foreground">{currentLabel}</p>
          {currentCriteria.length ? (
            <ol className="m-0 list-decimal pl-5 [overflow-wrap:anywhere]" data-current-criteria>
              {currentCriteria.map((c, i) => (
                <li key={i}>{c}</li>
              ))}
            </ol>
          ) : (
            <p className="m-0">None recorded</p>
          )}
        </div>
      </section>
    </div>
  );
}
