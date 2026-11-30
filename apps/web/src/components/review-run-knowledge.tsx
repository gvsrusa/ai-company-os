'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import type { RunEventPlace } from '@aicos/contracts';
import { when } from '@/components/chrome';
import { Button } from '@/components/ui/button';
import type { ReviewRunKnowledgeResult } from '@/app/attempt-actions';

type Loader = (runId: string) => Promise<ReviewRunKnowledgeResult>;
type Place = z.infer<typeof RunEventPlace>;
type Changes = Extract<ReviewRunKnowledgeResult, { kind: 'changes' }>['changes'];
/** What the reviewer was first shown for one run: its correction keys and the listed versions. */
type Seen = { keys: string[]; items: string[] };

/** One listed version with the correction it shows (head and invalidation, or invalidated). */
const itemKey = (c: Changes['items'][number]) =>
  c.correction.kind === 'superseded'
    ? `${c.version.id}:${c.correction.current.id}:${c.correction.current.status}`
    : `${c.version.id}:invalidated`;
const seenOf = (d: Changes): Seen => ({ keys: d.correctionKeys, items: d.items.map(itemKey) });

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/**
 * ADR-0166: "Knowledge changed since this run" inside a review decision form. It follows the
 * form's run select like "Brief used by this run" (ADR-0113): what is shown is always looked up
 * for the run selected now, and an answer for a run selected earlier never replaces it. Each
 * corrected version the run received is listed once, with links to every retrieval; searches
 * recorded before receipts are labelled unknown. Titles and reasons are plain text. Reading it
 * changes nothing: the decision is the reviewer's.
 *
 * ADR-0186: the form submits what was shown for the selected run (`reviewedKnowledge`: the run and
 * the keys of every corrected version, listed or not; "none" with no specific run; empty while
 * loading). The acceptance refuses a set that changed since. After every submission (the form's
 * reset) the selected run is read again; what is new compared with what the form first showed is
 * marked, so the reviewer inspects it before accepting again.
 */
export function ReviewRunKnowledge({
  tenantId,
  field,
  initialRunId,
  initial,
  load,
}: {
  tenantId: string;
  /** Name of the form's run select. */
  field: string;
  initialRunId: string;
  /** The default run's result, read with the page (none: loaded on mount). */
  initial: ReviewRunKnowledgeResult | null;
  load: Loader;
}) {
  const ref = useRef<HTMLElement>(null);
  const [selected, setSelected] = useState(initialRunId);
  const [results, setResults] = useState<Record<string, ReviewRunKnowledgeResult>>(
    initial && initialRunId ? { [initialRunId]: initial } : {},
  );
  const asked = useRef(new Set<string>(initial && initialRunId ? [initialRunId] : []));
  // The first answer read for each run: the baseline a later read is compared with.
  const [firstSeen, setFirstSeen] = useState<Record<string, Seen>>(
    initial?.kind === 'changes' && initialRunId ? { [initialRunId]: seenOf(initial.changes) } : {},
  );

  const fetchFor = useCallback(
    (runId: string) => {
      if (!runId || asked.current.has(runId)) return;
      asked.current.add(runId);
      load(runId)
        .catch((): ReviewRunKnowledgeResult => ({ kind: 'unavailable' }))
        // Stored under the run it was asked for: never under whichever run is selected now.
        .then((r) => {
          setResults((prev) => ({ ...prev, [runId]: r }));
          if (r.kind === 'changes')
            setFirstSeen((prev) => (prev[runId] ? prev : { ...prev, [runId]: seenOf(r.changes) }));
        });
    },
    [load],
  );
  /** Reads a run again (after a submission), keeping its first answer as the baseline. */
  const refresh = useCallback(
    (runId: string) => {
      if (!runId) return;
      asked.current.delete(runId);
      setResults((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => k !== runId)));
      fetchFor(runId);
    },
    [fetchFor],
  );

  useEffect(() => {
    const form = ref.current?.closest('form');
    if (!form) return;
    const value = () => {
      const el = form.elements.namedItem(field);
      return el instanceof HTMLSelectElement ? el.value : '';
    };
    const read = () => {
      const v = value();
      setSelected(v);
      fetchFor(v);
    };
    read();
    const onChange = (e: Event) => {
      if (e.target instanceof HTMLSelectElement && e.target.name === field) read();
    };
    // A reset follows every submission: read the selected run again (ADR-0186).
    const onReset = () =>
      setTimeout(() => {
        const v = value();
        setSelected(v);
        refresh(v);
      }, 0);
    form.addEventListener('change', onChange);
    form.addEventListener('reset', onReset);
    return () => {
      form.removeEventListener('change', onChange);
      form.removeEventListener('reset', onReset);
    };
  }, [field, fetchFor, refresh]);

  const retry = () => {
    asked.current.delete(selected);
    setResults((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => k !== selected)));
    fetchFor(selected);
  };

  const result = selected ? results[selected] : undefined;
  const d = result?.kind === 'changes' ? result.changes : null;
  // ADR-0186: corrections the form did not show when it was first read for this run.
  const base = selected ? firstSeen[selected] : undefined;
  const unseen = d && base ? d.correctionKeys.filter((k) => !base.keys.includes(k)).length : 0;
  const isNew = (c: Changes['items'][number]) =>
    unseen > 0 && !!base && !base.items.includes(itemKey(c));
  const newListed = d ? d.items.filter(isNew).length : 0;
  const bound = !selected ? 'none' : d ? `${selected}:${d.correctionKeys.join(',')}` : '';
  const entry = (id: string) => (d ? `/t/${tenantId}/c/${d.companyId}/knowledge/${id}` : '#');
  const event = (p: Place, text: string) => (
    <Link
      href={`/t/${tenantId}/run/${selected}${p.pageAfter < 0 ? '' : `?after=${p.pageAfter}`}#event-${p.seq}`}
      title={`Event sequence ${p.seq}`}
    >
      {text}
    </Link>
  );

  return (
    <section
      ref={ref}
      aria-labelledby={`${field}-knowledge-h`}
      className="grid gap-2 border-b py-3"
      data-knowledge-for={selected || 'none'}
    >
      <input type="hidden" name="reviewedKnowledge" value={bound} />
      <h3 id={`${field}-knowledge-h`} className="m-0 text-sm font-semibold">
        Knowledge changed since this run
      </h3>
      <div aria-live="polite" className="grid gap-2">
        {!selected ? (
          <p className="m-0 text-muted-foreground" data-knowledge-state="none">
            No specific run selected, so no run’s knowledge is compared.
          </p>
        ) : !result ? (
          <p className="m-0 text-muted-foreground" data-knowledge-state="loading">
            Checking the knowledge this run received…
          </p>
        ) : !d ? (
          <div className="grid gap-2" data-knowledge-state="unavailable">
            <p className="m-0 text-muted-foreground">
              Whether knowledge this run received was corrected since could not be read.
            </p>
            <div>
              <Button type="button" variant="outline" size="sm" onClick={retry}>
                Try again
              </Button>
            </div>
          </div>
        ) : (
          <div
            className="grid gap-2"
            data-knowledge-state="read"
            data-knowledge-changed={d.total}
            data-knowledge-unseen={unseen}
          >
            {unseen > 0 && (
              <p className="m-0 text-warning" role="note" data-knowledge-refreshed>
                <strong>Changed while this form was open:</strong>{' '}
                {unseen === 1
                  ? 'one more version this run received was corrected'
                  : `${unseen} more versions this run received were corrected`}{' '}
                (or corrected again) since the form first showed it.{' '}
                {newListed < unseen
                  ? newListed > 0
                    ? `${newListed} ${plural(newListed, 'is', 'are')} marked below; the rest ${plural(unseen - newListed, 'is', 'are')} not listed here. `
                    : `${plural(unseen, 'It is', 'They are')} not listed here; see all knowledge the run received. `
                  : `${plural(unseen, 'It is', 'They are')} marked below. `}
                Check whether the output depends on {plural(unseen, 'it', 'them')} before you accept
                again.
              </p>
            )}
            {d.total > 0 ? (
              <p className="m-0 text-warning" role="note">
                {d.total} knowledge {plural(d.total, 'version', 'versions')} this run received{' '}
                {plural(d.total, 'was', 'were')} corrected after it retrieved{' '}
                {plural(d.total, 'it', 'them')}. Check whether the output depends on{' '}
                {plural(d.total, 'it', 'them')}, or request rework.
              </p>
            ) : (
              <p className="m-0 text-muted-foreground">
                {d.searches === 0
                  ? 'This run made no knowledge search.'
                  : d.unrecordedSearches === d.searches
                    ? 'No recorded knowledge search to compare.'
                    : 'No knowledge this run received has been corrected since.'}
              </p>
            )}
            {d.items.length > 0 && (
              <ul className="m-0 grid list-none gap-2 p-0 [overflow-wrap:anywhere]">
                {d.items.map((c) => (
                  <li
                    key={c.version.id}
                    className="grid gap-0.5"
                    data-knowledge-version={c.version.id}
                    data-knowledge-new={isNew(c) || undefined}
                  >
                    {isNew(c) && (
                      <span className="text-[13px] font-semibold">
                        New since you opened this form
                      </span>
                    )}
                    <span>
                      Returned version: <Link href={entry(c.version.id)}>{c.version.title}</Link>
                    </span>
                    <span>
                      {c.correction.kind === 'superseded' ? (
                        <>
                          Superseded <span className="tabular-nums">{when(c.correction.at)}</span>{' '}
                          by{' '}
                          <Link href={entry(c.correction.successor.id)}>
                            {c.correction.successor.title}
                          </Link>
                          {c.correction.current.id !== c.correction.successor.id && (
                            <>
                              ; latest now{' '}
                              <Link href={entry(c.correction.current.id)}>
                                {c.correction.current.title}
                              </Link>
                            </>
                          )}
                          {c.correction.current.status === 'invalidated' && ' (invalidated)'}
                        </>
                      ) : (
                        <>
                          Invalidated
                          {c.correction.at && (
                            <>
                              {' '}
                              <span className="tabular-nums">{when(c.correction.at)}</span>
                            </>
                          )}
                          {c.correction.reason ? `: ${c.correction.reason}` : ''}
                        </>
                      )}
                    </span>
                    <span className="text-[13px] text-muted-foreground">
                      Retrieved {c.receipts === 1 ? 'once' : `${c.receipts} times`}:{' '}
                      {c.retrievals.map((r, i) => (
                        <span key={`${r.eventSeq}-${r.position}`}>
                          {i > 0 && ', '}
                          {event(r.place, `search ${r.place.position}, result ${r.position}`)}
                        </span>
                      ))}
                      {c.retrievalsTruncated && `, and ${c.receipts - c.retrievals.length} more`}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {d.total > d.items.length && (
              <p className="m-0 text-[13px] text-muted-foreground">
                The {d.items.length} most recently retrieved are listed.{' '}
                <Link href={`/t/${tenantId}/run/${selected}#knowledge-h`}>
                  See all knowledge the run received
                </Link>
              </p>
            )}
            {d.unrecordedSearches > 0 && (
              <p className="m-0 text-[13px]">
                {d.unrecordedSearches === 1
                  ? 'One knowledge search'
                  : `${d.unrecordedSearches} knowledge searches`}{' '}
                of this run (
                {d.unrecorded.map((p, i) => (
                  <span key={p.seq}>
                    {i > 0 && ', '}
                    {event(p, `event ${p.position}`)}
                  </span>
                ))}
                {d.unrecorded.length < d.unrecordedSearches && ', …'}) ran before receipts were
                recorded; whether {plural(d.unrecordedSearches, 'it', 'they')} returned since
                corrected knowledge is unknown.
              </p>
            )}
            {d.searches > 0 && (
              <p className="m-0 text-[13px] text-muted-foreground">
                A receipt records what a knowledge search returned to the run, not that the AI
                employee relied on it. This notice does not change the task or your decision.
              </p>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
