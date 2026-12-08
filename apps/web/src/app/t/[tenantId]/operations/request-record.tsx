import Link from 'next/link';
import { Fragment } from 'react';
import { Mono, Section, StatusBadge, Strip } from '@/components/bits';
import { usd, when } from '@/components/chrome';
import { BOUND, envelope, headline, moments, type RequestStatus } from './admission-status';

const RESERVATION: Record<NonNullable<RequestStatus['slot']>['state'], string> = {
  admitted: 'Reserved',
  settled: 'Released',
  reconciliationRequired: 'Fenced until reconciled',
};

/** The headline of one request: its state as a word and why, in the person's terms. */
export function RequestHeadline({ r }: { r: RequestStatus }) {
  const h = headline(r);
  return (
    <div className="notice" role="status">
      <p className="m-0 flex flex-wrap items-center gap-2 font-medium">
        <StatusBadge status={h.status} text={h.title} />
      </p>
      <p className="m-0 mt-1 text-sm">{h.detail}</p>
    </div>
  );
}

/**
 * Cowork 15b: one admission request in full (ADR-0221). Recorded times only; the person's own
 * request and bound; no queue rank, other companies' counts or inferred estimates.
 */
export function RequestRecord({ tenantId, r }: { tenantId: string; r: RequestStatus }) {
  const e = envelope(r);
  return (
    <>
      <RequestHeadline r={r} />
      <Strip
        label="Request summary"
        bays={[
          {
            label: 'Run',
            value: (
              <Link href={`/t/${tenantId}/run/${r.runId}`}>
                <Mono>{r.runId.slice(0, 8)}</Mono>
                <span className="sr-only"> (open the run)</span>
              </Link>
            ),
          },
          {
            label: 'Task',
            value: (
              <Link href={`/t/${tenantId}/task/${r.taskId}`} className="break-words">
                {r.taskTitle}
              </Link>
            ),
          },
          {
            label: 'Kind',
            value: r.attended ? 'Attended (someone started it)' : 'Unattended',
          },
          { label: 'Request', value: r.requestId, mono: true },
        ]}
      />
      <Section id="request-times-h" title="Times">
        <dl className="kv px-4 py-3">
          {moments(r).map((m) => (
            <Fragment key={m.label}>
              <dt>{m.label}</dt>
              <dd>
                {m.at ? (
                  <time dateTime={m.at} className="tabular-nums">
                    {when(m.at)}
                  </time>
                ) : (
                  <span className="text-muted-foreground">{m.note}</span>
                )}
              </dd>
            </Fragment>
          ))}
        </dl>
      </Section>
      <Section id="request-reservations-h" title="Reservations">
        <dl className="kv px-4 py-3">
          <dt>Execution slot</dt>
          <dd>{r.slot ? RESERVATION[r.slot.state] : 'None reserved'}</dd>
          <dt>Spend envelope</dt>
          <dd>
            {e.kind === 'attended' && 'None: attended work is limited by the run’s own budget.'}
            {e.kind === 'none' && 'None reserved yet.'}
            {e.kind === 'envelope' && (
              <>
                <span className="tabular-nums">
                  {usd(r.reservedMicros ?? 0)} reserved, {usd(r.settledMicros ?? 0)} settled,{' '}
                  {usd(r.outstandingMicros ?? 0)} not yet settled
                </span>
                {r.spend && <>. {RESERVATION[r.spend.state]}.</>}
                {e.unresolved && (
                  <p className="m-0 mt-1 text-destructive">
                    A provider charge is unresolved: its amount stays reserved until its outcome is
                    known. This is not a settled charge.
                  </p>
                )}
              </>
            )}
          </dd>
          {r.bound && (
            <>
              <dt>Applicable bound</dt>
              <dd>{BOUND[r.bound]}</dd>
            </>
          )}
          {r.limits && (
            <>
              <dt>Unattended limits</dt>
              <dd>
                Version {r.limits.version} (current, {r.limits.status}). The version in force when
                this request was decided is not recorded.
              </dd>
            </>
          )}
        </dl>
      </Section>
    </>
  );
}
