import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { z } from 'zod';
import {
  POOL_PROVIDER_MUTATIONS,
  RUN_LEASE_JOBS_MAX,
  type RunLeaseAttempt,
  type RunLeaseAttempts,
  type RunLeaseJob,
  type RunLeasePublication,
} from '@aicos/contracts';
import { DomainError, type PoolJobKind } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import { eventPlaces } from './event-places.js';

type In<T extends z.ZodType> = z.infer<T>;
type Mutation = { method: (typeof POOL_PROVIDER_MUTATIONS)[number]; acknowledged: boolean };

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const iso = (d: Date | string) => new Date(d).toISOString();
const str = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : null);

/** The stored mutation list, re-checked on the way out (stored as the worker sent it). */
function mutationsOf(v: unknown): Mutation[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((m: unknown) => {
    const o = m as { method?: unknown; acknowledged?: unknown } | null;
    return o &&
      typeof o.acknowledged === 'boolean' &&
      (POOL_PROVIDER_MUTATIONS as readonly unknown[]).includes(o.method)
      ? [{ method: o.method as Mutation['method'], acknowledged: o.acknowledged }]
      : [];
  });
}

/**
 * ADR-0162: a run's private-worker lease timeline for the inspector. Platform records (each
 * lease's granted deadline and renewals, how it ended) are kept apart from what a worker reported
 * when it stopped, and only the platform's verified publication evidence (the run's own
 * PR_OPENED / PUBLICATION_CONFLICT events) settles what exists on the provider. A pure read of
 * this run's own rows: nothing calls the worker, Temporal or GitHub.
 */
@Injectable()
export class RunLeaseAttemptsService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  async attempts(scope: TenantScope, runId: string): Promise<In<typeof RunLeaseAttempts>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const run = await trx
        .selectFrom('agent_runs')
        .select('id')
        .where('tenant_id', '=', scope.tenantId)
        .where('id', '=', runId)
        .executeTakeFirst();
      if (!run) throw notFound();
      const { rows: clock } = await sql<{ now: Date }>`SELECT now() AS now`.execute(trx);
      const now = new Date(clock[0]?.now ?? Date.now()).getTime();
      const jobs = await trx
        .selectFrom('pool_jobs')
        .select(['id', 'seq', 'kind', 'status', 'attempts', 'lease_expires_at', 'created_at'])
        .where('tenant_id', '=', scope.tenantId)
        .where('run_id', '=', runId)
        .orderBy('seq')
        .orderBy('created_at')
        .orderBy('id')
        .execute();
      if (!jobs.length) return { jobs: [], jobCount: 0, truncated: false };
      const attempts = await trx
        .selectFrom('pool_job_attempts')
        .selectAll()
        .where('tenant_id', '=', scope.tenantId)
        .where('run_id', '=', runId)
        .orderBy('job_id')
        .orderBy('attempt')
        .execute();
      const reports = await trx
        .selectFrom('pool_job_stop_reports')
        .selectAll()
        .where('tenant_id', '=', scope.tenantId)
        .where(
          'job_id',
          'in',
          jobs.map((j) => j.id),
        )
        .execute();
      const byJob = new Map<string, typeof attempts>();
      for (const a of attempts) byJob.set(a.job_id, [...(byJob.get(a.job_id) ?? []), a]);
      const report = new Map(reports.map((r) => [`${r.job_id}:${r.attempt}`, r]));

      const timelineOf = (j: (typeof jobs)[number]): In<typeof RunLeaseAttempt>[] =>
        (byJob.get(j.id) ?? []).map((a) => {
          const jobId = j.id;
          // An open attempt's lease ends when the job's own lease does: the current attempt
          // holds the job's lease, an earlier one that nothing closed has run out.
          const until =
            a.ended_as === null && a.attempt === j.attempts && j.lease_expires_at
              ? new Date(j.lease_expires_at)
              : new Date(a.granted_until);
          const lease: In<typeof RunLeaseAttempt>['lease'] =
            a.ended_as === 'lease_ran_out'
              ? 'ran_out'
              : (a.ended_as ??
                (a.attempt === j.attempts && j.status === 'leased' && until.getTime() > now
                  ? 'held'
                  : 'ran_out'));
          const r = report.get(`${jobId}:${a.attempt}`);
          return {
            attempt: a.attempt,
            leasedAt: iso(a.leased_at),
            grantedUntil: iso(a.granted_until),
            renewalsGranted: a.renewals,
            lastRenewedAt: a.last_renewed_at ? iso(a.last_renewed_at) : null,
            lease,
            endedAt: a.ended_at ? iso(a.ended_at) : lease === 'ran_out' ? iso(until) : null,
            stop: r ? 'reported' : lease === 'ran_out' ? 'unconfirmed' : 'not_applicable',
            workerStop: r
              ? {
                  reason: r.reason,
                  confirmedUntil: r.confirmed_until ? iso(r.confirmed_until) : null,
                  mutations: mutationsOf(r.mutations),
                  workerVersion: r.worker_version,
                  receivedAt: iso(r.received_at),
                  leaseHeldAtReceipt: r.lease_held_at_receipt,
                }
              : null,
          };
        });

      // Only jobs whose leases need explaining: another attempt, a lease that ran out, a report.
      const explained = jobs
        .map((j) => ({ j, timeline: timelineOf(j) }))
        .filter(
          ({ j, timeline }) =>
            j.attempts > 1 ||
            j.status === 'expired' ||
            timeline.some((a) => a.lease === 'ran_out' || a.workerStop !== null),
        );
      const shown = explained.slice(0, RUN_LEASE_JOBS_MAX);

      // The verified publication evidence of each shown publish job: the first PR_OPENED or
      // PUBLICATION_CONFLICT at or after its sequence and before the run's next publish job.
      const publishSeqs = jobs.filter((j) => j.kind === 'publish').map((j) => j.seq);
      const evidence = shown.some(({ j }) => j.kind === 'publish')
        ? await trx
            .selectFrom('run_events')
            .select(['seq', 'type', 'payload'])
            .where('tenant_id', '=', scope.tenantId)
            .where('run_id', '=', runId)
            .where('type', 'in', ['PR_OPENED', 'PUBLICATION_CONFLICT'])
            .orderBy('seq')
            .limit(200)
            .execute()
        : [];
      const pubEvent = new Map<string, (typeof evidence)[number]>();
      for (const { j } of shown) {
        if (j.kind !== 'publish') continue;
        const next = publishSeqs.find((s) => s > j.seq);
        const e = evidence.find((x) => x.seq >= j.seq && (next === undefined || x.seq < next));
        if (e) pubEvent.set(j.id, e);
      }
      const places = await eventPlaces(
        trx,
        scope.tenantId,
        [...pubEvent.values()].map((e) => ({ runId, seq: e.seq })),
      );

      const out: In<typeof RunLeaseJob>[] = shown.map(({ j, timeline }) => {
        const e = pubEvent.get(j.id);
        const p = (e?.payload ?? {}) as Record<string, unknown>;
        const place = e ? places.get(`${runId}:${e.seq}`) : undefined;
        const publication: In<typeof RunLeasePublication> | null =
          e && place
            ? {
                outcome: e.type === 'PR_OPENED' ? 'pull_request' : 'conflict',
                place,
                number:
                  Number.isInteger(p.number) && (p.number as number) > 0
                    ? (p.number as number)
                    : null,
                url: e.type === 'PR_OPENED' ? str(p.url) : null,
                branch: str(p.branch),
                headSha: str(p.headSha),
                verified: e.type === 'PR_OPENED' && typeof p.treeSha === 'string',
                recovered: p.recovered === true,
                conflictKind: e.type === 'PUBLICATION_CONFLICT' ? str(p.kind) : null,
              }
            : null;
        const lost = timeline.some((a) => a.lease === 'ran_out') || j.status === 'expired';
        const externalEffect: In<typeof RunLeaseJob>['externalEffect'] =
          j.kind !== 'publish'
            ? null
            : publication?.outcome === 'conflict'
              ? 'conflict'
              : publication?.verified
                ? 'verified'
                : lost || publication
                  ? 'unverified'
                  : null;
        const recorded = new Set(timeline.map((a) => a.attempt));
        return {
          jobId: j.id,
          seq: j.seq,
          kind: j.kind as PoolJobKind,
          status: j.status,
          attempts: j.attempts,
          historyComplete: Array.from({ length: j.attempts }, (_, i) => i + 1).every((n) =>
            recorded.has(n),
          ),
          timeline,
          publication,
          externalEffect,
        };
      });
      return { jobs: out, jobCount: jobs.length, truncated: explained.length > shown.length };
    });
  }
}
