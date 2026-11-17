import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { WorkerPool, WorkerPoolCreate, WorkerPoolHeartbeatResult } from '@aicos/contracts';
import {
  DomainError,
  POOL_OFFLINE_AFTER_SECONDS,
  POOL_TOKEN_PATTERN,
  workerPoolsEnabled,
} from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB, ENV } from '../tokens.js';
import type { Env } from '../config/env.js';
import { recordChange } from '../audit/record.js';
import type { Ctx } from './runtime.service.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;

const sha = (s: string) => `sha256:${createHash('sha256').update(s).digest('hex')}`;
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const unauthenticated = () =>
  new DomainError('unauthenticated', 'A valid, active worker pool token is required.');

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

const toPool = (r: PoolRow): In<typeof WorkerPool> => ({
  id: r.id,
  companyId: r.company_id,
  name: r.name,
  taskQueue: r.task_queue,
  status: r.status,
  online: r.status === 'active' && r.online,
  lastSeenAt: r.last_seen_at ? r.last_seen_at.toISOString() : null,
  lastVersion: r.last_version,
  createdAt: r.created_at.toISOString(),
  revokedAt: r.revoked_at ? r.revoked_at.toISOString() : null,
});

/**
 * Private outbound-only worker pools (RUN-012, ADR-0035). A pool is a Temporal task queue that a
 * customer-hosted worker polls; it is identified to the platform only by its token, which is
 * shown once and stored as a SHA-256 digest.
 */
@Injectable()
export class WorkerPoolsService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** WORKER_POOLS_ENABLED (ADR-0035): off in production until Temporal isolates pool queues. */
  enabled(): boolean {
    return workerPoolsEnabled({
      NODE_ENV: this.env.NODE_ENV,
      WORKER_POOLS_ENABLED: this.env.WORKER_POOLS_ENABLED,
    });
  }

  assertEnabled(): void {
    if (!this.enabled())
      throw new DomainError(
        'conflict',
        'Private worker pools are disabled on this deployment (WORKER_POOLS_ENABLED=false): they need Temporal isolation per pool first (ADR-0035).',
      );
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
      return { items: rows.map((r) => toPool(r as PoolRow)) };
    });
  }

  async get(scope: TenantScope, id: string) {
    const r = await withTenantTx(this.db, scope, (trx) =>
      this.select(trx).where('id', '=', id).executeTakeFirst(),
    );
    if (!r) throw notFound();
    return toPool(r as PoolRow);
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
    const token = /^Bearer (\S+)$/.exec(authorization ?? '')?.[1];
    if (!token || !POOL_TOKEN_PATTERN.test(token)) throw unauthenticated();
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
}
