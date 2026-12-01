import { CompanyAdmission, CompanyPage } from '@aicos/contracts';
import Link from 'next/link';
import { Section } from '@/components/bits';
import { when } from '@/components/chrome';
import { Badge } from '@/components/ui/badge';
import { FormOverlay } from '@/components/overlay';
import { ActionForm } from '@/components/action-form';
import { api } from '@/server/api';
import { must } from '@/server/data';
import { setAdmissionAction } from './actions';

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
    })),
  );
  const coverage = rows[0]?.a;
  return (
    <Section id="admission-h" title="New task runs" className="md:col-span-2">
      {rows.length === 0 ? (
        <p className="m-0 px-4 py-5 text-muted-foreground">No companies yet.</p>
      ) : (
        <ul className="m-0 list-none divide-y p-0">
          {rows.map(({ c, a }) => {
            const busy = a.inFlight.queuedRuns + a.inFlight.runningRuns;
            return (
              <li key={c.id} className="flex flex-wrap items-start gap-x-4 gap-y-2 px-4 py-3">
                <div className="min-w-48 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link href={`/t/${tenantId}/c/${c.id}`} className="font-medium">
                      {c.name}
                    </Link>
                    {a.paused ? (
                      <Badge variant="destructive">Paused</Badge>
                    ) : (
                      <Badge variant="secondary">Admitting</Badge>
                    )}
                  </div>
                  {a.paused && a.decidedBy && a.decidedAt && (
                    <p className="m-0 mt-1 text-sm">
                      {a.decidedBy.you ? 'You' : a.decidedBy.name} paused new runs{' '}
                      {when(a.decidedAt)}: {a.reason}
                    </p>
                  )}
                  <p className="m-0 mt-1 text-sm text-muted-foreground">
                    Already admitted: {busy} {busy === 1 ? 'run' : 'runs'} queued or running,{' '}
                    {a.inFlight.leasedPrivateJobs} private{' '}
                    {a.inFlight.leasedPrivateJobs === 1 ? 'job' : 'jobs'} on a worker,{' '}
                    {a.inFlight.deferredStarts} authorized to start later.
                  </p>
                </div>
                {a.changePermitted && (
                  <FormOverlay
                    trigger={
                      <>
                        {a.paused ? 'Resume new runs' : 'Pause new runs'}
                        <span className="sr-only">: {c.name}</span>
                      </>
                    }
                    variant={a.paused ? 'outline' : 'destructive'}
                    size="sm"
                    title={`${a.paused ? 'Resume' : 'Pause'} new task runs for ${c.name}`}
                    description={
                      a.paused
                        ? 'New starts, plan launches and new authorizations work again. Runs authorized earlier that failed during the pause stay failed; authorize them again.'
                        : `Stops: ${a.covers.join('; ')}. Keeps going: ${a.doesNotCover.join('; ')}.`
                    }
                  >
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
        <p className="m-0 border-t px-4 py-2 text-xs text-muted-foreground">
          A pause does not cancel work already admitted. It does not cover:{' '}
          {coverage.doesNotCover.join('; ')}.
        </p>
      )}
    </Section>
  );
}
