import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  WorkerPool,
  WorkerPoolCreate,
  WorkerPoolHeartbeatResult,
  WorkerPoolJob,
  WorkerPoolJobFailure,
  WorkerPoolJobStopped,
  WorkerPoolLease,
} from '@aicos/contracts';
import {
  DomainError,
  POOL_LEASE_MAX_WAIT_SECONDS,
  POOL_OFFLINE_AFTER_SECONDS,
  POOL_TOKEN_PATTERN,
  poolJobOperation,
  poolJobRelease,
  poolWorkerLacks,
  poolWorkerVersionStatus,
  PRIVATE_WORKER_REQUIRED,
  type PoolJobKind,
} from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB, ENV } from '../tokens.js';
import type { Env } from '../config/env.js';
import { recordChange } from '../audit/record.js';
import type { Ctx } from './runtime.service.js';
import {
  onlinePoolVersions,
  poolVersionStatusOf,
  type OnlineVersion,
} from './pool-worker-version.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;

const sha = (s: string) => `sha256:${createHash('sha256').update(s).digest('hex')}`;
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const unauthenticated = () =>
  new DomainError('unauthenticated', 'A valid, active worker pool token is required.');
/** The pool token from `Authorization: Bearer …`; malformed tokens never reach the database. */
function bearer(authorization: string | undefined): string {
  const token = /^Bearer (\S+)$/.exec(authorization ?? '')?.[1];
  if (!token || !POOL_TOKEN_PATTERN.test(token)) throw unauthenticated();
  return token;
}

/** Online = seen within POOL_OFFLINE_AFTER_SECONDS, judged by the database clock. */
const ONLINE = sql<boolean>`coalesce(last_seen_at > now() - make_interval(secs => ${POOL_OFFLINE_AFTER_SECONDS}), false)`;

const COLUMNS = [
  'id',
  'company_id',
  'name',
  'task_queue',
  'status',
  'last_seen_at',
  'last_version',
  'created_at',
  'revoked_at',
] as const;

interface PoolRow {
  id: string;
  company_id: string;
  name: string;
  task_queue: string;
  status: 'active' | 'revoked';
  last_seen_at: Date | null;
  last_version: string | null;
  created_at: Date;
  revoked_at: Date | null;
  online: boolean;
}

/** ADR-0129: what the pool's workers reported recently, and the jobs that wait for one. */
interface PoolDetail {
  online: OnlineVersion[];
  waiting: In<typeof WorkerPool>['waitingJobs'];
}
const NO_DETAIL: PoolDetail = { online: [], waiting: [] };

const toPool = (r: PoolRow, d: PoolDetail = NO_DETAIL): In<typeof WorkerPool> => ({
  id: r.id,
  companyId: r.company_id,
  name: r.name,
  taskQueue: r.task_queue,
  status: r.status,
  online: r.status === 'active' && r.online,
  lastSeenAt: r.last_seen_at ? r.last_seen_at.toISOString() : null,
  lastVersion: r.last_version,
  versionStatus: poolVersionStatusOf(
    r.last_version,
    r.status === 'active' && r.online ? d.online : [],
  ),
  onlineVersions:
    r.status === 'active' && r.online
      ? d.online.map((v) => ({
          version: v.version,
          versionStatus: v.versionStatus,
          lastSeenAt: v.lastSeenAt.toISOString(),
        }))
      : [],
  waitingJobs: r.status === 'active' ? d.waiting : [],
  createdAt: r.created_at.toISOString(),
  revokedAt: r.revoked_at ? r.revoked_at.toISOString() : null,
});

/** Long-poll interval of the lease endpoint (database poll, no busy loop). */
const LEASE_POLL_MS = 500;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((res) => {
    if (signal.aborted) return res();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      res();
    }
    signal.addEventListener('abort', done, { once: true });
  });

/** What the report definer function answered, as an HTTP problem (or nothing when accepted). */
function reportProblem(outcome: string): DomainError | null {
  switch (outcome) {
    case 'accepted':
      return null;
    case 'not_found':
      return notFound();
    case 'cancelled':
      return new DomainError('conflict', 'The job was cancelled (its run was cancelled or ended).');
    case 'finished':
      return new DomainError('conflict', 'The job was already answered or has expired.');
    default:
      return new DomainError(
        'conflict',
        'The lease is no longer held: it expired or the job was leased again.',
      );
  }
}

/**
 * Private outbound-only worker pools (RUN-012, ADR-0035, ADR-0046). A customer-hosted worker
 * leases its pool's jobs over HTTPS; it is identified to the platform only by its token, which
 * is shown once and stored as a SHA-256 digest.
 */
@Injectable()
export class WorkerPoolsService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** WORKER_POOLS_ENABLED (ADR-0035, ADR-0046): an operator switch, off unless enabled. */
  enabled(): boolean {
    return this.env.POOLS_ENABLED;
  }

  assertEnabled(): void {
    if (!this.enabled())
      throw new DomainError(
        'conflict',
        'Private worker pools are disabled on this deployment (WORKER_POOLS_ENABLED is not true).',
      );
  }

  /** ADR-0129: online versions and waiting jobs of these pools (tenant context, RLS). */
  private async details(trx: Trx, ids: string[]): Promise<Map<string, PoolDetail>> {
    const out = new Map<string, PoolDetail>();
    if (ids.length === 0) return out;
    const online = await onlinePoolVersions(trx, ids);
    // ADR-0132: open jobs a known-old worker passed over: a live sign that they wait for another.
    const jobs = await trx
      .selectFrom('pool_jobs')
      .select([
        'id',
        'pool_id',
        'run_id',
        'kind',
        'operation',
        'needs',
        'created_at',
        'passed_over_at',
        'passed_over_version',
      ])
      .where('pool_id', 'in', ids)
      .where('status', 'in', ['queued', 'leased'])
      .where(
        'passed_over_at',
        '>',
        sql<Date>`now() - make_interval(secs => ${POOL_OFFLINE_AFTER_SECONDS})`,
      )
      .where(sql<boolean>`(lease_expires_at IS NULL OR lease_expires_at <= now())`)
      .orderBy('created_at')
      .orderBy('id')
      .limit(20 * ids.length)
      .execute();
    for (const id of ids) out.set(id, { online: online.get(id) ?? [], waiting: [] });
    for (const j of jobs) {
      const d = out.get(j.pool_id);
      if (!d || d.waiting.length >= 20 || !j.passed_over_at || !j.passed_over_version) continue;
      d.waiting.push({
        jobId: j.id,
        runId: j.run_id,
        kind: j.kind,
        operation: poolJobOperation(j.operation),
        requiredVersion: poolJobRelease(j.needs),
        queuedAt: j.created_at.toISOString(),
        passedOverAt: j.passed_over_at.toISOString(),
        passedOverVersion: j.passed_over_version,
      });
    }
    return out;
  }

  private select(trx: Trx) {
    return trx
      .selectFrom('worker_pools')
      .select([...COLUMNS])
      .select(ONLINE.as('online'));
  }

  async create(trx: Trx, ctx: Ctx, companyId: string, input: In<typeof WorkerPoolCreate>) {
    this.assertEnabled();
    const company = await trx
      .selectFrom('companies')
      .select('id')
      .where('id', '=', companyId)
      .executeTakeFirst();
    if (!company) throw notFound();
    // 256 random bits; only the digest is stored, so the token cannot be shown again.
    const token = `aicos_pool_${randomBytes(32).toString('base64url')}`;
    const row = await trx
      .insertInto('worker_pools')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: companyId,
        name: input.name,
        task_queue: `pool-${randomUUID()}`,
        token_sha256: sha(token),
        created_by: ctx.scope.userId,
      })
      .returning([...COLUMNS])
      .returning(ONLINE.as('online'))
      .executeTakeFirstOrThrow();
    await recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action: 'worker_pool.created',
      resourceType: 'worker_pool',
      resourceId: row.id,
      metadata: { name: row.name, taskQueue: row.task_queue },
      event: {
        type: 'WorkerPoolCreated',
        version: 1,
        payload: { poolId: row.id, companyId, taskQueue: row.task_queue },
      },
    });
    return { ...toPool(row as PoolRow), token };
  }

  async list(scope: TenantScope, companyId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      const company = await trx
        .selectFrom('companies')
        .select('id')
        .where('id', '=', companyId)
        .executeTakeFirst();
      if (!company) throw notFound();
      // ponytail: pools per company are few; unpaginated with a hard cap of 200.
      const rows = await this.select(trx)
        .where('company_id', '=', companyId)
        .orderBy('created_at')
        .limit(200)
        .execute();
      const d = await this.details(
        trx,
        rows.map((r) => r.id),
      );
      return {
        items: rows.map((r) => toPool(r as PoolRow, d.get(r.id))),
        poolsEnabled: this.enabled(),
        requiredWorkerVersion: PRIVATE_WORKER_REQUIRED,
      };
    });
  }

  async get(scope: TenantScope, id: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      const r = await this.select(trx).where('id', '=', id).executeTakeFirst();
      if (!r) throw notFound();
      return toPool(r as PoolRow, (await this.details(trx, [r.id])).get(r.id));
    });
  }

  /** Terminal: the token stops authenticating and runs no longer use the pool's queue. */
  async revoke(ctx: Ctx, id: string) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const cur = await trx
        .selectFrom('worker_pools')
        .select(['id', 'status', 'company_id'])
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!cur) throw notFound();
      if (cur.status === 'revoked')
        throw new DomainError('conflict', 'The worker pool is already revoked.');
      await trx
        .updateTable('worker_pools')
        .set({ status: 'revoked', revoked_at: new Date(), revoked_by: ctx.scope.userId })
        .where('id', '=', id)
        .execute();
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'worker_pool.revoked',
        resourceType: 'worker_pool',
        resourceId: id,
        metadata: {},
        event: {
          type: 'WorkerPoolRevoked',
          version: 1,
          payload: { poolId: id, companyId: cur.company_id },
        },
      });
      const row = await this.select(trx).where('id', '=', id).executeTakeFirstOrThrow();
      return toPool(row as PoolRow);
    });
  }

  /**
   * Heartbeat of a private worker, authenticated only by its pool token. The token is matched by
   * digest inside a narrow definer function (no tenant context exists yet); an unknown, malformed
   * or revoked token is a uniform 401. Order: feature flag, token format, then the body (the
   * lookup also records the reported version, so the body is parsed before it), then the lookup.
   */
  async heartbeat(
    authorization: string | undefined,
    body: () => { version: string },
  ): Promise<In<typeof WorkerPoolHeartbeatResult>> {
    this.assertEnabled();
    const token = bearer(authorization);
    const { version } = body();
    const rows = await sql<{
      pool_id: string;
      tenant_id: string;
      task_queue: string;
    }>`SELECT pool_id, tenant_id, task_queue FROM auth.worker_pool_heartbeat(${sha(token)}, ${version})`.execute(
      this.db,
    );
    const r = rows.rows[0];
    if (!r) throw unauthenticated();
    return {
      poolId: r.pool_id,
      tenantId: r.tenant_id,
      taskQueue: r.task_queue,
      offlineAfterSeconds: POOL_OFFLINE_AFTER_SECONDS,
    };
  }

  /**
   * Leases the next job of the token's own pool (ADR-0046), long-polling up to `waitSeconds`
   * (default and maximum 20) at 500 ms database polls; `null` when there is none. `onPool` runs
   * once the token matched an active pool and before anything is leased (per-pool rate limit),
   * so a refused request never strands a leased job. Leasing also records the pool as seen.
   */
  async lease(
    authorization: string | undefined,
    body: () => In<typeof WorkerPoolLease>,
    onPool: (poolId: string) => void,
    signal: AbortSignal,
  ): Promise<In<typeof WorkerPoolJob> | null> {
    this.assertEnabled();
    const digest = sha(bearer(authorization));
    const { version, waitSeconds = POOL_LEASE_MAX_WAIT_SECONDS } = body();
    // ADR-0129, ADR-0132: the polling worker's own version decides which jobs it may take: it
    // is never given a job whose input carries a feature its release lacks.
    const versionStatus = poolWorkerVersionStatus(version);
    const lacks = poolWorkerLacks(version);
    const seen = await sql<{
      pool_id: string;
    }>`SELECT pool_id FROM auth.worker_pool_heartbeat(${digest}, ${version})`.execute(this.db);
    const poolId = seen.rows[0]?.pool_id;
    if (!poolId) throw unauthenticated();
    onPool(poolId);
    const until = Date.now() + waitSeconds * 1000;
    for (;;) {
      const rows = await sql<{
        pool_id: string;
        job_id: string | null;
        lease_id: string | null;
        kind: PoolJobKind | null;
        input: Record<string, unknown> | null;
        attempt: number | null;
        lease_expires_at: Date | null;
      }>`SELECT * FROM auth.worker_pool_lease(${digest}, ${version}, ${versionStatus}, ${lacks}::text[])`.execute(
        this.db,
      );
      const r = rows.rows[0];
      // Revoked while waiting: the same uniform 401.
      if (!r) throw unauthenticated();
      if (r.job_id && r.lease_id && r.kind && r.input && r.attempt && r.lease_expires_at)
        return {
          jobId: r.job_id,
          leaseId: r.lease_id,
          kind: r.kind,
          input: r.input,
          attempt: r.attempt,
          leaseExpiresAt: r.lease_expires_at.toISOString(),
        };
      if (signal.aborted || Date.now() + LEASE_POLL_MS > until) return null;
      await sleep(LEASE_POLL_MS, signal);
    }
  }

  /**
   * Renews, completes or fails a job of the token's own pool under the lease it was given
   * (ADR-0046). Another pool's or tenant's job is 404; a cancelled job, a repeated answer and a
   * lost or expired lease are 409. The result itself is stored as data: the platform worker
   * re-validates it with the pool contract before anything reaches the run.
   */
  async report(
    authorization: string | undefined,
    jobId: string,
    body: () =>
      | { kind: 'renew'; leaseId: string }
      | { kind: 'complete'; leaseId: string; result: Record<string, unknown> }
      | ({ kind: 'fail' } & In<typeof WorkerPoolJobFailure>),
  ): Promise<{ leaseExpiresAt: string | null }> {
    // Order as for the heartbeat: flag, token format, then the body, then the lookup.
    this.assertEnabled();
    const digest = sha(bearer(authorization));
    const action = body();
    const rows = await sql<{
      pool_id: string;
      outcome: string;
      lease_expires_at: Date | null;
    }>`SELECT * FROM auth.worker_pool_job_report(${digest}, ${jobId}::uuid, ${action.leaseId}::uuid,
         ${action.kind},
         ${action.kind === 'complete' ? JSON.stringify(action.result) : null}::jsonb,
         ${action.kind === 'fail' ? action.errorType : null},
         ${action.kind === 'fail' ? action.message : null},
         ${action.kind === 'fail' ? action.retryable : null}::boolean)`.execute(this.db);
    const r = rows.rows[0];
    if (!r) throw unauthenticated();
    const problem = reportProblem(r.outcome);
    if (problem) throw problem;
    return { leaseExpiresAt: r.lease_expires_at ? r.lease_expires_at.toISOString() : null };
  }

  /**
   * ADR-0162: a private worker's report that it stopped one attempt of its pool's job (named by
   * that attempt's lease id). Recorded as the worker's own diagnostic account, at most once per
   * attempt and whenever it arrives, also after the lease ended or another attempt answered:
   * it never touches the job, its lease or its result. Another pool's or tenant's job, or a
   * lease id that was never this job's, is 404.
   */
  async stopped(
    authorization: string | undefined,
    jobId: string,
    body: () => In<typeof WorkerPoolJobStopped>,
  ): Promise<{ outcome: 'recorded' | 'duplicate' }> {
    this.assertEnabled();
    const digest = sha(bearer(authorization));
    const r = body();
    const rows = await sql<{
      pool_id: string;
      outcome: string;
    }>`SELECT * FROM auth.worker_pool_job_stopped(${digest}, ${jobId}::uuid, ${r.leaseId}::uuid,
         ${r.reason}, ${r.confirmedLeaseExpiresAt}::timestamptz, ${JSON.stringify(r.mutations)}::jsonb,
         ${r.version ?? null})`.execute(this.db);
    const row = rows.rows[0];
    if (!row) throw unauthenticated();
    if (row.outcome === 'recorded' || row.outcome === 'duplicate') return { outcome: row.outcome };
    if (row.outcome === 'not_found') throw notFound();
    throw new DomainError('validation_failed', 'The stop report is invalid.');
  }
}
