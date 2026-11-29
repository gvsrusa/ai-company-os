import type { z } from 'zod';
import type { RunAbandonmentReview } from '@aicos/contracts';
import { usd, when } from '@/components/chrome';
import { Section } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { personLabel, type People } from '@/components/person';
import { abandonRunAction } from '@/app/runtime-actions';

type Review = z.infer<typeof RunAbandonmentReview>;

const OBSERVED: Record<string, string> = {
  NOT_FOUND: 'No history of the workflow (it may have expired)',
  UNREACHABLE: 'The execution service could not be reached',
};
const DELIVERY: Record<string, string> = {
  pending: 'not confirmed by the execution service yet',
  delivered: 'delivered to the workflow',
  run_ended: 'the run had ended',
  workflow_closed: 'the workflow was already gone',
};
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * ADR-0097: an owner closes a fenced run whose outcome cannot be known. Shown while the run is
 * open with an unknown outcome, and afterwards as the recorded decision. The decision is local:
 * it never says that work already sent was undone or cost nothing.
 */
export function RunAbandonPanel({
  tenantId,
  review,
  people,
}: {
  tenantId: string;
  review: Review;
  people: People;
}) {
  const a = review.abandonment;
  const o = review.observation;
  if (a)
    return (
      <div className="mb-5">
        <Section id="abandon-h" title="Closed with an unknown outcome">
          <p className="m-0 px-4 pt-3">
            {personLabel(a.decidedBy, people)} closed this run on{' '}
            <span className="tabular-nums">{when(a.decidedAt)}</span> while its outcome could not be
            known. This was a decision on the platform: whether work sent before the cancellation
            finished is still unknown, and nothing was undone.
          </p>
          <dl className="kv px-4 py-3">
            <dt>Reason</dt>
            <dd className="whitespace-pre-wrap">{a.reason}</dd>
            <dt>Last observation</dt>
            <dd>
              {OBSERVED[a.workflowStatus]}
              {a.lastCheckedAt && (
                <>
                  , <span className="tabular-nums">{when(a.lastCheckedAt)}</span>
                </>
              )}
            </dd>
            <dt>Cancellation requested</dt>
            <dd className="tabular-nums">{when(a.cancelRequestedAt)}</dd>
            <dt>Unsettled model calls</dt>
            <dd>
              {a.unsettledCalls === 0
                ? 'None'
                : `${plural(a.unsettledCalls, 'call')}, ${usd(a.unsettledMicros)} held in full until reconciled (they may have been sent)`}
            </dd>
          </dl>
        </Section>
      </div>
    );
  const live = review.runState === 'queued' || review.runState === 'running';
  if (!live || o?.state !== 'unknown') return null;
  const fenced = !review.blockers.includes('not_fenced');
  const owner = !review.blockers.includes('not_owner');
  return (
    <div className="mb-5">
      <Section id="abandon-h" title="Close this run">
        <p className="m-0 px-4 pt-3 text-muted-foreground">
          {fenced
            ? 'Its cancellation is committed, so nothing new can start. An owner may close the run with its outcome left unknown.'
            : 'To close a run whose outcome is unknown, cancel it first so nothing new can start.'}
        </p>
        <dl className="kv px-4 py-3">
          <dt>Last observation</dt>
          <dd>
            {OBSERVED[o.workflowStatus ?? ''] ?? 'Unknown'}
            {o.lastCheckedAt && (
              <>
                , <span className="tabular-nums">{when(o.lastCheckedAt)}</span>
              </>
            )}{' '}
            ({plural(o.checks, 'check')})
          </dd>
          <dt>Cancellation</dt>
          <dd>
            {review.cancellation ? (
              <>
                Requested{' '}
                <span className="tabular-nums">{when(review.cancellation.requestedAt)}</span>
                {review.cancellation.requestedBy &&
                  ` by ${personLabel(review.cancellation.requestedBy, people)}`}
                {review.cancellation.delivery && `; ${DELIVERY[review.cancellation.delivery]}`}
              </>
            ) : (
              'Not requested'
            )}
          </dd>
          <dt>Recorded effects</dt>
          <dd>
            {plural(review.effects.modelCalls, 'model call')},{' '}
            {plural(review.effects.toolEffects, 'tool effect')},{' '}
            {plural(review.effects.publications, 'publication')};{' '}
            {plural(review.effects.events, 'event')}
            {review.effects.lastEventAt && (
              <>
                , the last <span className="tabular-nums">{when(review.effects.lastEventAt)}</span>
              </>
            )}
          </dd>
          <dt>Unsettled model calls</dt>
          <dd>
            {review.unsettled.calls === 0
              ? 'None'
              : `${plural(review.unsettled.calls, 'call')}, ${usd(review.unsettled.micros)}: they may have been sent and stay held in full`}
          </dd>
        </dl>
        {fenced && !owner && (
          <p className="m-0 px-4 pb-3 text-muted-foreground">Only an owner can close this run.</p>
        )}
        {review.eligible && (
          <div className="border-t px-4 py-3">
            <ActionForm
              id="abandon"
              confirm={{
                title: 'Abandon this run?',
                description:
                  'The run is recorded as failed by your decision. Its outcome stays unknown: work already sent is not undone and unsettled calls stay held in full. Retrying the task starts a new, distinct run.',
                action: 'Abandon run',
              }}
              destructive
              action={abandonRunAction.bind(null, tenantId, review.runId, o.revision)}
              submit="Abandon run"
              pending="Closing…"
              fields={[
                {
                  kind: 'textarea',
                  name: 'reason',
                  label: 'Reason',
                  help: 'Recorded with your name on the run and in the audit trail.',
                  required: true,
                  maxLength: 2000,
                },
              ]}
            />
          </div>
        )}
      </Section>
    </div>
  );
}
