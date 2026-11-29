import Link from 'next/link';
import type { z } from 'zod';
import type { RunBrief } from '@aicos/contracts';
import { Mono, Section } from '@/components/bits';
import { when } from '@/components/chrome';
import { briefChangeText } from '@/components/run-brief-text';

/**
 * "Brief used by this run" (ADR-0107): what the run was given when it was queued. Task text and
 * requirement statements are people's or a tracker's text: rendered as plain text only.
 */
export function RunBriefSection({
  tenantId,
  brief,
}: {
  tenantId: string;
  brief: z.infer<typeof RunBrief>;
}) {
  const b = brief.brief;
  const changed = briefChangeText(brief.changes);
  return (
    <Section id="brief-h" title="Brief used by this run">
      {!b ? (
        <p className="m-0 px-4 py-3 text-muted-foreground">
          Not captured: this run was queued before briefs were fixed per run. It read the task as it
          was when it started, without its linked requirements.
        </p>
      ) : (
        <div className="grid gap-3 px-4 py-3">
          <p className="m-0 text-muted-foreground">
            Fixed when the run was queued
            {brief.capturedAt && (
              <>
                {' '}
                <span className="tabular-nums">{when(brief.capturedAt)}</span>
              </>
            )}
            ; later edits to the task apply to later runs.
            {b.trackerText &&
              ' The title and description were copied from a tracker issue and given to the run as data, not instructions.'}
          </p>
          {changed && (
            <p className="m-0 text-warning" role="note">
              The task has changed since: {changed}. Review the output against this brief, or start
              a new run for the current one.
            </p>
          )}
          <dl className="kv">
            <dt>Title</dt>
            <dd className="[overflow-wrap:anywhere]">{b.title}</dd>
            <dt>Description</dt>
            <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">
              {b.description || <span className="text-muted-foreground">None</span>}
            </dd>
            <dt>Acceptance criteria</dt>
            <dd>
              {b.acceptanceCriteria.length ? (
                <ol className="m-0 pl-5 [overflow-wrap:anywhere]">
                  {b.acceptanceCriteria.map((c, i) => (
                    <li key={i}>{c}</li>
                  ))}
                </ol>
              ) : (
                <span className="text-muted-foreground">None recorded</span>
              )}
            </dd>
            <dt>Requirements</dt>
            <dd>
              {b.requirements.length ? (
                <ul className="m-0 grid list-none gap-1 p-0 [overflow-wrap:anywhere]">
                  {b.requirements.map((r) => (
                    <li key={r.id}>
                      <Link href={`/t/${tenantId}/r/${r.id}`}>
                        <Mono>{r.key}</Mono>
                      </Link>{' '}
                      <span className="text-muted-foreground">v{r.version}</span>: {r.statement}
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="text-muted-foreground">No agreed requirement was linked</span>
              )}
            </dd>
          </dl>
        </div>
      )}
    </Section>
  );
}
