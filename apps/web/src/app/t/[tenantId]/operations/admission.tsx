import {
  CompanyAdmission,
  CompanyAdmissionLimits,
  CompanyPage,
  StopReport,
} from '@aicos/contracts';
import Link from 'next/link';
import { Section, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import { api } from '@/server/api';
import { must } from '@/server/data';
import { setAdmissionAction } from './actions';
import { Unattended } from './unattended';

/**
 * ADR-0194: pause or resume new task runs per company. Each row states what a pause covers and
 * what keeps running, and how much work was admitted before the current decision.
 */
export async function AdmissionSection({ tenantId }: { tenantId: string }) {
  const t = { tenantId };
  // ponytail: one read per company on the first 50; page it when tenants have more companies.
  const companies = await api(
    CompanyPage,
    `/v1/tenants/${encodeURIComponent(tenantId)}/companies?limit=50`,
    t,
  ).then(must);
  const rows = await Promise.all(
    companies.items.map(async (c) => ({
      c,
      a: await api(CompanyAdmission, `/v1/companies/${encodeURIComponent(c.id)}/admission`, t).then(
        must,
      ),
      l: await api(
        CompanyAdmissionLimits,
        `/v1/companies/${encodeURIComponent(c.id)}/admission-limits`,
        t,
      ),
    })),
  );
  const coverage = rows[0]?.a;
  const report = await api(
    StopReport,
    `/v1/tenants/${encodeURIComponent(tenantId)}/stop-report`,
    t,
  );
  const stops = new Map(report.ok ? report.data.companies.map((c) => [c.companyId, c]) : []);
  const fleet = coverage?.fleet;
  return (
    <Section id="admission-h" title="New task runs" className="md:col-span-2">
      {fleet?.stopped && (
        <p role="status" className="m-0 border-b bg-destructive/5 px-4 py-3 text-sm">
          The platform operator stopped all agent work on this deployment
          {fleet.since ? ` at ${when(fleet.since)}` : ''}. Nothing new starts and running work stops
          at its next step in every company until the operator lifts the stop.
        </p>
      )}
      {rows.length === 0 ? (
        <p className="m-0 px-4 py-5 text-muted-foreground">No companies yet.</p>
      ) : (
        <ul className="m-0 list-none divide-y p-0">
          {rows.map(({ c, a, l }) => {
            const stop = stops.get(c.id);
            const busy = a.inFlight.queuedRuns + a.inFlight.runningRuns;
            return (
              <li key={c.id} className="flex flex-wrap items-start gap-x-4 gap-y-2 px-4 py-3">
                <div className="min-w-48 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link href={`/t/${tenantId}/c/${c.id}`} className="font-medium">
                      {c.name}
                    </Link>
                    {a.paused ? (
                      <StatusBadge status="paused" text="Paused" />
                    ) : (
                      <StatusBadge status="healthy" text="Admitting" />
                    )}
                  </div>
                  {a.paused && a.decidedBy && a.decidedAt && (
                    <div className="mt-1 text-sm">
                      <p className="m-0">
                        {a.decidedBy.you ? 'You' : a.decidedBy.name} paused new runs{' '}
                        {when(a.decidedAt)}.
                      </p>
                      <p className="m-0">Reason: “{a.reason}”</p>
                    </div>
                  )}
                  {(a.paused || fleet?.stopped) && stop && (
                    <p className="m-0 mt-1 text-sm">
                      Since the stop: {stop.stoppedAtNextEffect} stopped at their next step,{' '}
                      {stop.unknownOutcomes} with an outcome still unknown
                      {stop.nextLeaseExpiry
                        ? `; the next private lease runs out ${when(stop.nextLeaseExpiry)}`
                        : ''}
                      .
                    </p>
                  )}
                  <p className="m-0 mt-1 text-sm text-muted-foreground">
                    Already admitted: {busy} {busy === 1 ? 'run' : 'runs'} queued or running,{' '}
                    {a.inFlight.leasedPrivateJobs} private{' '}
                    {a.inFlight.leasedPrivateJobs === 1 ? 'job' : 'jobs'} on a worker,{' '}
                    {a.inFlight.deferredStarts} authorized to start later.
                  </p>
                  {l.ok ? (
                    <Unattended tenantId={tenantId} name={c.name} l={l.data} />
                  ) : (
                    <p role="alert" className="m-0 mt-1 text-sm text-destructive">
                      Unattended spend limits could not be loaded:{' '}
                      {l.problem.detail ?? l.problem.title}
                    </p>
                  )}
                </div>
                {a.changePermitted && (
                  <FormOverlay
                    trigger={
                      <span>
                        {a.paused ? 'Resume new runs' : 'Pause new runs'}
                        <span className="sr-only">{`: ${c.name}`}</span>
                      </span>
                    }
                    variant={a.paused ? 'outline' : 'destructive'}
                    size="sm"
                    title={`${a.paused ? 'Resume' : 'Pause'} new task runs for ${c.name}`}
                    description={
                      a.paused
                        ? 'New starts, plan launches and new authorizations work again.'
                        : 'New work stops entering this company until someone resumes it.'
                    }
                  >
                    {a.paused ? (
                      <p className="m-0 mb-3 text-sm">
                        Runs authorized earlier that failed during the pause stay failed; authorize
                        them again.
                      </p>
                    ) : (
                      <div className="mb-3 grid gap-3 text-sm sm:grid-cols-2">
                        <div>
                          <h3 className="m-0 mb-1 text-sm font-medium">Stops</h3>
                          <ul className="m-0 list-disc space-y-1 ps-5">
                            {a.covers.map((x) => (
                              <li key={x}>{x}</li>
                            ))}
                          </ul>
                        </div>
                        <div>
                          <h3 className="m-0 mb-1 text-sm font-medium">Keeps going</h3>
                          <ul className="m-0 list-disc space-y-1 ps-5">
                            {a.doesNotCover.map((x) => (
                              <li key={x}>{x}</li>
                            ))}
                          </ul>
                        </div>
                      </div>
                    )}
                    <ActionForm
                      id={`admission-${c.id}`}
                      action={setAdmissionAction.bind(
                        null,
                        tenantId,
                        c.id,
                        c.name,
                        a.generation,
                        !a.paused,
                      )}
                      submit={a.paused ? 'Resume new runs' : 'Pause new runs'}
                      pending="Saving…"
                      destructive={!a.paused}
                      fields={[
                        {
                          kind: 'textarea',
                          name: 'reason',
                          label: 'Reason',
                          help: 'Recorded with your name and shown to everyone who can see this company.',
                          required: true,
                          maxLength: 500,
                        },
                      ]}
                    />
                  </FormOverlay>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {coverage && (
        <div className="border-t px-4 py-3 text-[13px] text-muted-foreground">
          <p className="m-0">A pause does not cancel work already admitted. It does not cover:</p>
          <ul className="m-0 list-disc ps-5">
            {coverage.doesNotCover.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </div>
      )}
    </Section>
  );
}
