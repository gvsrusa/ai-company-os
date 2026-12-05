import type { ReactNode } from 'react';
import type { z } from 'zod';
import type {
  RunEventPlace,
  RunLeaseAttempt,
  RunLeaseAttempts,
  RunLeaseJob,
} from '@aicos/contracts';
import { Mono, Section, StatusBadge } from '@/components/bits';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

type Leases = z.infer<typeof RunLeaseAttempts>;
type Job = z.infer<typeof RunLeaseJob>;
type Attempt = z.infer<typeof RunLeaseAttempt>;
type Place = z.infer<typeof RunEventPlace>;

/** Lease deadlines matter to the second: date, then time with seconds, in UTC. */
const fmt = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium',
  timeStyle: 'medium',
  timeZone: 'UTC',
});
const at = (iso: string) => `${fmt.format(new Date(iso))} UTC`;

const KIND: Record<Job['kind'], string> = {
  model_step: 'Model call',
  workspace_tool: 'Workspace tool',
  run_tests: 'Test run',
  prepare_workspace: 'Working copy',
  publish: 'Publication',
  baseline_tests: 'Baseline tests',
  plan_step: 'Planning call',
};
const METHOD: Record<string, string> = {
  treeWithChanges: 'create file tree',
  commitToNewBranch: 'create branch commit',
  openPullRequest: 'open pull request',
  mergePullRequest: 'merge pull request',
};
const LEASE: Record<Attempt['lease'], ReactNode> = {
  held: <StatusBadge status="running" text="Lease held" />,
  completed: <StatusBadge status="completed" text="Answered" />,
  failed: <StatusBadge status="failed" text="Failed (answered)" />,
  cancelled: <StatusBadge status="cancelled" text="Cancelled" />,
  ran_out: <StatusBadge status="expired" text="Lease ran out" />,
};

/** What the worker said, attributed to it; a lease that ran out without a word says so. */
function WorkerStop({ a }: { a: Attempt }) {
  if (a.stop === 'not_applicable')
    return <span className="text-muted-foreground">No report needed</span>;
  if (a.stop === 'unconfirmed' || !a.workerStop)
    return (
      <>
        <StatusBadge status="pending" text="Worker stop unconfirmed" />
        <span className="block text-[13px] text-muted-foreground">
          No report from the worker. It may still be partitioned, or never reconnected.
        </span>
      </>
    );
  const w = a.workerStop;
  const missed =
    w.confirmedUntil !== null && Date.parse(w.confirmedUntil) < Date.parse(a.grantedUntil);
  return (
    <>
      <span>
        Worker reports it stopped:{' '}
        {w.reason === 'lease_expired'
          ? 'its confirmed deadline passed'
          : 'the platform refused a renewal'}
      </span>
      <span className="block text-[13px] text-muted-foreground">
        {w.confirmedUntil
          ? `Worker last confirmed the lease until ${at(w.confirmedUntil)}`
          : 'Worker had no confirmed deadline'}
        {missed && '; a later renewal the platform granted did not reach it'}.
      </span>
      <span className="block text-[13px] text-muted-foreground">
        {w.mutations.length === 0
          ? 'Worker reports no provider write was sent (unverified).'
          : `Worker reports sending: ${w.mutations
              .map(
                (m) =>
                  `${METHOD[m.method] ?? m.method} (${m.acknowledged ? 'acknowledged' : 'no acknowledgement'})`,
              )
              .join(', ')}.`}
      </span>
      <span className="block text-[13px] text-muted-foreground">
        Received {at(w.receivedAt)}
        {w.leaseHeldAtReceipt
          ? ', while the platform still held the lease'
          : ', after the lease ended'}
        {w.workerVersion ? (
          <>
            {' '}
            from <Mono>{w.workerVersion}</Mono>
          </>
        ) : null}
        .
      </span>
    </>
  );
}

/** Whether anyone needs to look at the provider, settled only by verified evidence. */
function Effect({ job, eventLink }: { job: Job; eventLink: (place: Place) => ReactNode }) {
  const p = job.publication;
  if (job.externalEffect === null)
    return job.kind === 'publish' ? null : (
      <p className="m-0 px-4 py-2 text-[13px] text-muted-foreground">
        This step makes no repository write.
      </p>
    );
  if (job.externalEffect === 'verified' && p)
    return (
      <p className="m-0 px-4 py-2">
        <StatusBadge status="verified" text="Verified" /> The platform verified pull request
        {p.number !== null ? ` #${p.number}` : ''}
        {p.branch ? (
          <>
            {' '}
            on <Mono>{p.branch}</Mono>
          </>
        ) : null}
        {p.recovered ? ', found from an earlier attempt instead of created again' : ''} (
        {eventLink(p.place)}). No manual check is needed.
      </p>
    );
  if (job.externalEffect === 'conflict' && p)
    return (
      <p className="m-0 px-4 py-2">
        <StatusBadge status="failed" text="Conflict" /> The platform found a branch or pull request
        that does not match the tested change ({eventLink(p.place)}). Inspect it on GitHub.
      </p>
    );
  return (
    <p className="m-0 px-4 py-2">
      <StatusBadge status="pending" text="Not verified" /> No verified branch or pull request was
      recorded after an attempt ended without an answer. Check GitHub for a branch or pull request
      this run may have created.
    </p>
  );
}

/**
 * ADR-0162: the run's private-worker lease timeline: for each step whose lease ran out, was
 * taken again or was reported stopped, every attempt with the platform's last granted deadline,
 * the worker's own stop report (or that none arrived), and the verified publication result that
 * settles what exists on the provider.
 */
export function LeaseAttemptsSection({
  leases,
  eventLink,
}: {
  leases: Leases;
  eventLink: (place: Place) => ReactNode;
}) {
  return (
    <Section
      id="leases-h"
      title="Private worker leases"
      count={leases.jobs.length}
      className="md:col-span-2"
    >
      <p className="m-0 border-b px-4 py-2 text-muted-foreground">
        Steps whose lease ran out, was taken again or was reported stopped. “Platform” is what the
        platform granted; “Worker” is the worker’s own report.
        {leases.truncated && ` Showing the first ${leases.jobs.length}.`}
      </p>
      {leases.jobs.map((job) => (
        <div key={job.jobId} className="border-b last:border-b-0">
          <h3 className="m-0 px-4 pt-3 pb-1 text-sm font-medium">
            {KIND[job.kind]} at sequence {job.seq.toLocaleString('en')}{' '}
            <span className="font-normal text-muted-foreground">
              {', '}
              {job.attempts} {job.attempts === 1 ? 'attempt' : 'attempts'}
            </span>
          </h3>
          {!job.historyComplete && (
            <p className="m-0 px-4 pb-1 text-[13px] text-muted-foreground">
              Earlier attempts happened before lease history was recorded.
            </p>
          )}
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Attempt</TableHead>
                <TableHead className="max-sm:hidden">Platform</TableHead>
                <TableHead className="pr-4">Worker</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {job.timeline.map((a) => (
                <TableRow key={a.attempt} className="align-top">
                  <TableCell className="pl-4 whitespace-normal">
                    <span className="block">Attempt {a.attempt}</span>
                    {LEASE[a.lease]}
                    <span className="block text-[13px] text-muted-foreground sm:hidden">
                      Platform granted until {at(a.grantedUntil)}
                    </span>
                  </TableCell>
                  <TableCell className="whitespace-normal max-sm:hidden">
                    <span className="block">Granted until {at(a.grantedUntil)}</span>
                    <span className="block text-[13px] text-muted-foreground">
                      Leased {at(a.leasedAt)}, {a.renewalsGranted}{' '}
                      {a.renewalsGranted === 1 ? 'renewal' : 'renewals'} granted
                      {a.endedAt && a.lease !== 'held' ? `, ended ${at(a.endedAt)}` : ''}
                    </span>
                  </TableCell>
                  <TableCell className="pr-4 whitespace-normal">
                    <WorkerStop a={a} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <Effect job={job} eventLink={eventLink} />
        </div>
      ))}
    </Section>
  );
}
