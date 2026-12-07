import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import { AgentList, RunReviewList, type AgentRun } from '@aicos/contracts';
import type { z } from 'zod';
import { Section, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { Badge } from '@/components/ui/badge';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import { api } from '@/server/api';
import { requestReviewAction } from '@/app/run-review-actions';

/**
 * ADR-0197: independent, read-only reviews of this run's published change. Each review is pinned
 * to the commit it read; once the pull request moves on, its findings are marked as describing an
 * earlier commit.
 */
export async function RunReviews({
  tenantId,
  run,
  companyId,
  write,
}: {
  tenantId: string;
  run: z.infer<typeof AgentRun>;
  companyId: string | null;
  write: boolean;
}) {
  const t = { tenantId };
  const list = await api(RunReviewList, `/v1/agent-runs/${encodeURIComponent(run.id)}/reviews`, t);
  if (!list.ok) return null;
  const reviews = list.data.items;
  const live = reviews.some((r) => r.state === 'queued' || r.state === 'running');
  const offer = write && run.state === 'succeeded' && !live && companyId !== null;
  const agents =
    offer && companyId
      ? await api(AgentList, `/v1/companies/${encodeURIComponent(companyId)}/agents`, t)
      : null;
  const reviewers =
    agents?.ok === true
      ? agents.data.items.filter((a) => a.status === 'active' && a.id !== run.agentId)
      : [];
  if (reviews.length === 0 && run.state !== 'succeeded') return null;
  const short = (s: string) => s.slice(0, 7);
  const RANK = { high: 3, medium: 2, low: 1 } as const;
  const TONE = { high: 'failed', medium: 'requested', low: 'neutral' } as const;
  const SEVERITY = { high: 'High', medium: 'Medium', low: 'Low' } as const;
  return (
    <Section id="reviews-h" title="Independent review" className="md:col-span-2">
      {reviews.length === 0 ? (
        <p className="m-0 px-4 py-4 text-muted-foreground">
          No review yet. Another AI employee can read the published change, its last test log and
          the acceptance criteria, and report findings. It cannot change, test or publish anything.
        </p>
      ) : (
        <ul className="m-0 list-none divide-y p-0">
          {reviews.map((r) => (
            <li key={r.runId} className="px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <Link href={`/t/${tenantId}/run/${r.runId}`} className="font-medium">
                  {r.agentName}
                  <span className="sr-only">{`'s review of commit ${short(r.headSha)}, ${when(r.requestedAt)}`}</span>
                </Link>
                <span className="text-sm text-muted-foreground">
                  read commit <code>{short(r.headSha)}</code>, {when(r.requestedAt)}
                </span>
                {r.state === 'queued' || r.state === 'running' ? (
                  <Badge variant="secondary">Reviewing</Badge>
                ) : r.state === 'succeeded' ? (
                  r.current ? (
                    (() => {
                      const worst = r.findings.reduce<'high' | 'medium' | 'low' | null>(
                        (w, f) => (w === null || RANK[f.severity] > RANK[w] ? f.severity : w),
                        null,
                      );
                      const n = r.findings.length;
                      return worst === null ? (
                        <StatusBadge status="healthy" text="No findings" />
                      ) : (
                        <StatusBadge
                          status={TONE[worst]}
                          text={
                            n === 1
                              ? `1 ${SEVERITY[worst].toLowerCase()} finding`
                              : `${n} findings, highest ${SEVERITY[worst].toLowerCase()}`
                          }
                        />
                      );
                    })()
                  ) : (
                    <Badge variant="outline" className="bg-warning/10 text-warning">
                      Earlier commit
                    </Badge>
                  )
                ) : (
                  <StatusBadge status="failed" text={`Review ${r.state}`} />
                )}
              </div>
              {r.state === 'succeeded' && !r.current && (
                <p className="m-0 mt-1 text-sm">
                  The pull request has moved to{' '}
                  <code>
                    {list.data.currentHeadSha
                      ? short(list.data.currentHeadSha)
                      : 'an unknown commit'}
                  </code>{' '}
                  since this review; these findings describe the earlier commit and do not count for
                  it.
                </p>
              )}
              {(r.state === 'failed' || r.state === 'cancelled') && (
                <p className="m-0 mt-1 text-sm">
                  No findings were recorded.{' '}
                  <Link href={`/t/${tenantId}/run/${r.runId}`}>
                    See why in the review run
                    <span className="sr-only">{` of ${r.agentName}, ${when(r.requestedAt)}`}</span>
                  </Link>
                  ; you can request another review.
                </p>
              )}
              {r.findings.length > 0 && (
                <ul className="m-0 mt-2 list-none space-y-2 p-0">
                  {r.findings.map((f, i) => (
                    <li key={i} className="rounded-md bg-muted px-3 py-2 text-sm">
                      <StatusBadge status={TONE[f.severity]} text={SEVERITY[f.severity]} />
                      {f.path && (
                        <>
                          {', '}
                          <code>
                            {f.path}
                            {f.line ? `:${f.line}` : ''}
                          </code>
                        </>
                      )}
                      {f.criterion && <>, criterion “{f.criterion}”</>}
                      <p className="m-0 mt-1">{f.message}</p>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}
      {offer && (
        <div className="border-t px-4 py-3">
          {reviewers.length === 0 ? (
            <p className="m-0 text-sm text-muted-foreground">
              A review needs another active AI employee in this company.
            </p>
          ) : (
            <FormOverlay
              trigger="Request a review"
              size="sm"
              title="Request an independent review"
              description="The reviewer reads only the evidence pinned now: the published commits, the files this run wrote, its last test log and the acceptance criteria. It is offered no tools that change, test or publish anything, and it does not change this task."
            >
              <ActionForm
                id={`review-${run.id}`}
                action={requestReviewAction.bind(null, tenantId, run.id)}
                idempotencyKey={randomUUID()}
                submit="Request review"
                pending="Requesting…"
                fields={[
                  {
                    kind: 'select',
                    name: 'agentId',
                    label: 'Reviewer',
                    defaultValue: reviewers[0]?.id ?? '',
                    options: reviewers.map((a) => ({
                      value: a.id,
                      label: `${a.name}, ${a.roleTitle}`,
                    })),
                  },
                ]}
              />
            </FormOverlay>
          )}
        </div>
      )}
    </Section>
  );
}
