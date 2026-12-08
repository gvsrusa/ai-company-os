import type { CompanyAdmissionLimits } from '@aicos/contracts';
import type { z } from 'zod';
import Link from 'next/link';
import { StatusBadge } from '@/components/bits';
import { usd, when } from '@/components/chrome';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import { setAdmissionLimitsAction } from './actions';
import { usdInput } from './spend';

type Limits = z.infer<typeof CompanyAdmissionLimits>;
type Request = Limits['requests'][number];

/** Concise words for why a request waits or how it ended (ADR-0221). */
const REASON: Record<NonNullable<Request['reason']>, string> = {
  capacity: 'waiting for a free slot',
  paused: 'held: new runs are paused',
  fleetStopped: 'held: all agent work is stopped',
  budgetExhausted: 'held: the company’s 24-hour unattended amount is used up',
  mandateExhausted: 'held: the standing authorization’s budget is used up',
  projectCap: 'held: the project’s monthly limit is reached',
  parentExhausted: 'held: the parent run’s amount is used up',
  deadline: 'expired: not started before its deadline',
  unknownOutcome: 'a provider call’s outcome is unknown; its amount stays reserved',
  runEnded: 'the run ended before it started',
};
const DISPOSITION: Record<Request['disposition'], [string, string]> = {
  queued: ['queued', 'Queued'],
  held: ['paused', 'Held'],
  admitted: ['running', 'Admitted'],
  expired: ['expired', 'Expired'],
  settled: ['succeeded', 'Settled'],
  reconciliationRequired: ['blocked', 'Needs reconciliation'],
};

function authorization(l: Limits): string {
  if (l.status === 'none')
    return 'Unattended paid work is not authorized: runs nobody is watching may spend $0.';
  if (l.status === 'revoked') return 'Unattended paid work is off ($0).';
  if (l.status === 'expired' || !l.expiresAt)
    return `The authorization expired${l.expiresAt ? ` ${when(l.expiresAt)}` : ''}; unattended runs may spend $0.`;
  return `Unattended runs may spend up to ${usd(l.perOccurrenceMicros)} each and ${usd(l.rolling24hMicros)} per 24 hours, until ${when(l.expiresAt)}.`;
}

/**
 * ADR-0221: one company's authorization of unattended paid work, what it has committed in the
 * last 24 hours, and its queued, held, unresolved and recently expired requests.
 */
export function Unattended({ tenantId, name, l }: { tenantId: string; name: string; l: Limits }) {
  const u = l.usage;
  const n = l.counts;
  const active = l.status === 'active';
  return (
    <div className="mt-2 text-sm">
      <p className="m-0">
        {authorization(l)}
        {l.authorizedBy && l.authorizedAt && (
          <span className="text-muted-foreground">
            {' '}
            Set by {l.authorizedBy.you ? 'you' : l.authorizedBy.name} {when(l.authorizedAt)}.
          </span>
        )}
      </p>
      {u.settledMicros24h + u.outstandingMicros + u.openEnvelopeMicros > 0 && (
        <p className="m-0 mt-1 text-muted-foreground">
          Last 24 hours: {usd(u.settledMicros24h)} spent, {usd(u.outstandingMicros)} in calls not
          yet settled, {usd(u.openEnvelopeMicros)} reserved for running work;{' '}
          {usd(u.remainingMicros)} left.
        </p>
      )}
      <p className="m-0 mt-1 text-muted-foreground">
        {n.queued + n.held + n.reconciliationRequired === 0
          ? 'Nothing is waiting to start.'
          : `${n.queued} queued, ${n.held} held, ${n.reconciliationRequired} awaiting reconciliation.`}
        {n.expired24h > 0 && ` ${n.expired24h} expired in the last 24 hours.`}
      </p>
      {l.requests.length > 0 && (
        <details className="mt-1">
          <summary className="cursor-pointer">
            Show {l.requests.length} waiting or unresolved{' '}
            {l.requests.length === 1 ? 'request' : 'requests'}
            <span className="sr-only">{` for ${name}`}</span>
          </summary>
          <ul className="m-0 mt-1 list-none space-y-1 p-0">
            {l.requests.map((r) => {
              const [status, text] = DISPOSITION[r.disposition];
              const waiting = r.disposition === 'queued' || r.disposition === 'held';
              return (
                <li key={r.requestId} className="flex flex-wrap items-baseline gap-x-2">
                  <StatusBadge status={status} text={text} />
                  <Link href={`/t/${tenantId}/run/${r.runId}`} className="min-w-0 break-words">
                    {r.taskTitle}
                  </Link>
                  <span className="text-muted-foreground">
                    {r.reason ? REASON[r.reason] : ''}
                    {waiting ? ` · since ${when(r.queuedAt)}, expires ${when(r.deadlineAt)}` : ''}
                    {r.outstandingMicros ? ` · ${usd(r.outstandingMicros)} unresolved` : ''}
                  </span>
                  <Link
                    href={`/t/${tenantId}/operations/admission/${l.companyId}/${r.requestId}`}
                    className="text-sm"
                  >
                    Request details<span className="sr-only">{`: ${r.taskTitle}`}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </details>
      )}
      {l.changePermitted && (
        <div className="mt-2">
          <FormOverlay
            trigger={
              <span>
                {active ? 'Change unattended spend' : 'Authorize unattended spend'}
                <span className="sr-only">{`: ${name}`}</span>
              </span>
            }
            variant="outline"
            size="sm"
            title={`Unattended paid work for ${name}`}
            description="For runs nobody is watching: runs authorized to start later, review steps and standing authorizations. Each run stays within its project, run and authorization limits too."
          >
            <ActionForm
              id={`admission-limits-${l.companyId}`}
              action={setAdmissionLimitsAction.bind(null, tenantId, l.companyId, name, l.version)}
              submit="Save limits"
              pending="Saving…"
              fields={[
                {
                  kind: 'text',
                  name: 'perOccurrence',
                  label: 'Most one run may spend (US dollars)',
                  help: 'At most $1. Enter 0 to turn unattended paid work off.',
                  required: true,
                  maxLength: 12,
                  defaultValue: usdInput(active ? l.perOccurrenceMicros : 0),
                },
                {
                  kind: 'text',
                  name: 'rolling24h',
                  label: 'Most the company may spend per 24 hours (US dollars)',
                  help: 'At most $10, counting money already spent and calls not yet settled.',
                  required: true,
                  maxLength: 12,
                  defaultValue: usdInput(active ? l.rolling24hMicros : 0),
                },
                {
                  kind: 'number',
                  name: 'days',
                  label: 'Expires after (days)',
                  min: 1,
                  max: 30,
                  defaultValue: 7,
                },
              ]}
            />
          </FormOverlay>
        </div>
      )}
    </div>
  );
}
