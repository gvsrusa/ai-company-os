import { Inject, Injectable } from '@nestjs/common';
import type { Kysely } from 'kysely';
import type { z } from 'zod';
import type {
  ChangeRecord,
  ChangeRecordCreate,
  ChangeRecordRollback,
  ChangeRecordVerify,
} from '@aicos/contracts';
import { CHANGE_TRANSITIONS, DomainError, type ChangeStatus } from '@aicos/domain';
import {
  isCheckViolation,
  withTenantTx,
  type DB as Schema,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import type { ActorCtx } from '../common/actor-tx.js';
import { evidenceFor, notFound, stale, toChange, type ChangeRow, type Trx } from './mappers.js';

type In<T extends z.ZodType> = z.infer<T>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Remediation change records (OPS-005; ADR-0041): a rollback and verification plan are
 * mandatory; high-risk changes are approved only through an approved `change.implement`
 * request; low/medium ones by someone other than the author; verification records evidence;
 * a rollback may name the rollback deployment that carried it out (ADR-0038).
 */
@Injectable()
export class ChangeRecordsService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  private audit(
    trx: Trx,
    ctx: ActorCtx,
    action: string,
    r: ChangeRow,
    metadata: Record<string, unknown>,
    event: string,
  ) {
    return recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action,
      resourceType: 'change_record',
      resourceId: r.id,
      metadata: { taskId: r.task_id, signalId: r.signal_id, risk: r.risk, ...metadata },
      event: {
        type: event,
        version: r.version,
        payload: { id: r.id, status: r.status, ...metadata },
      },
    });
  }

  private async view(trx: Trx, r: ChangeRow): Promise<In<typeof ChangeRecord>> {
    return toChange(r, (await evidenceFor(trx, [r.id])).get(r.id) ?? []);
  }

  async create(
    trx: Trx,
    ctx: ActorCtx,
    taskId: string,
    input: In<typeof ChangeRecordCreate>,
  ): Promise<In<typeof ChangeRecord>> {
    const task = await trx
      .selectFrom('tasks')
      .select(['id', 'company_id', 'source', 'source_ref'])
      .where('id', '=', taskId)
      .executeTakeFirst();
    if (!task) throw notFound();
    // A change record links a signal only through that signal's remediation task: an untriaged
    // signal (no task yet) is triaged first. Without an explicit signal, the task's own incident
    // signal is linked when the task is its remediation task.
    let signalId: string | null = null;
    const candidate =
      input.signalId ??
      (task.source === 'incident' && task.source_ref && UUID.test(task.source_ref)
        ? task.source_ref
        : null);
    if (candidate) {
      const s = await trx
        .selectFrom('signals')
        .select(['id', 'company_id', 'task_id'])
        .where('id', '=', candidate)
        .executeTakeFirst();
      if (input.signalId) {
        if (!s || s.company_id !== task.company_id)
          throw new DomainError('validation_failed', 'signalId is not a signal of this company.', {
            errors: [{ path: 'signalId', message: 'not found in this company' }],
          });
        if (!s.task_id)
          throw new DomainError(
            'conflict',
            'That signal has no remediation task yet; triage it first.',
          );
        if (s.task_id !== task.id)
          throw new DomainError('conflict', 'That signal is remediated by another task.');
      }
      if (s && s.task_id === task.id) signalId = s.id;
    }
    const row = await trx
      .insertInto('change_records')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: task.company_id,
        task_id: task.id,
        signal_id: signalId,
        summary: input.summary,
        rollback_plan: input.rollbackPlan,
        risk: input.risk,
        verification_plan: input.verificationPlan,
        created_by: ctx.scope.userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit(trx, ctx, 'change_record.created', row, {}, 'ChangeRecordCreated');
    return this.view(trx, row);
  }

  async listForTask(scope: TenantScope, taskId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      const t = await trx
        .selectFrom('tasks')
        .select('id')
        .where('id', '=', taskId)
        .executeTakeFirst();
      if (!t) throw notFound();
      const rows = await trx
        .selectFrom('change_records')
        .selectAll()
        .where('task_id', '=', taskId)
        .orderBy('created_at')
        .execute();
      const ev = await evidenceFor(
        trx,
        rows.map((r) => r.id),
      );
      return { items: rows.map((r) => toChange(r, ev.get(r.id) ?? [])) };
    });
  }

  async get(scope: TenantScope, id: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      const r = await trx
        .selectFrom('change_records')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!r) throw notFound();
      return this.view(trx, r);
    });
  }

  /** Runs one transition on a locked, version-checked record. */
  private transition(
    ctx: ActorCtx,
    id: string,
    expected: number,
    to: ChangeStatus,
    apply: (trx: Trx, r: ChangeRow) => Promise<ChangeRow>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const r = await trx
        .selectFrom('change_records')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!r) throw notFound();
      if (r.version !== expected) throw stale();
      if (!CHANGE_TRANSITIONS[r.status].includes(to))
        throw new DomainError('conflict', `A ${r.status} change record cannot become ${to}.`);
      try {
        return await this.view(trx, await apply(trx, r));
      } catch (e) {
        if (isCheckViolation(e))
          throw new DomainError('conflict', 'The change record does not allow this transition.');
        throw e;
      }
    });
  }

  /** Low/medium risk only, by someone other than the author (separation of duties). */
  approve(ctx: ActorCtx, id: string, expected: number) {
    return this.transition(ctx, id, expected, 'approved', async (trx, r) => {
      if (r.risk === 'high')
        throw new DomainError(
          'conflict',
          'A high-risk change needs an approved change.implement request; ask for one in the approval center.',
        );
      if (r.created_by === ctx.scope.userId)
        throw new DomainError('forbidden', 'The author of a change record cannot approve it.');
      const row = await trx
        .updateTable('change_records')
        .set({ status: 'approved', approved_by: ctx.scope.userId, approved_at: new Date() })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(trx, ctx, 'change_record.approved', row, {}, 'ChangeRecordApproved');
      return row;
    });
  }

  implement(ctx: ActorCtx, id: string, expected: number) {
    return this.transition(ctx, id, expected, 'implemented', async (trx) => {
      const row = await trx
        .updateTable('change_records')
        .set({
          status: 'implemented',
          implemented_by: ctx.scope.userId,
          implemented_at: new Date(),
        })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(trx, ctx, 'change_record.implemented', row, {}, 'ChangeRecordImplemented');
      return row;
    });
  }

  verify(ctx: ActorCtx, id: string, expected: number, input: In<typeof ChangeRecordVerify>) {
    return this.transition(ctx, id, expected, 'verified', async (trx, r) => {
      const ev = await trx
        .insertInto('evidence_records')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: r.company_id,
          subject_type: 'change_record',
          subject_id: r.id,
          evidence_type: 'verification',
          origin: 'platform:change-verification',
          artifact_uri: input.artifactUri ?? null,
          summary: JSON.stringify({
            observed: input.summary,
            verificationPlan: r.verification_plan,
          }),
          verifier_id: ctx.scope.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const row = await trx
        .updateTable('change_records')
        .set({ status: 'verified', verified_by: ctx.scope.userId, verified_at: new Date() })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'change_record.verified',
        row,
        { evidenceId: ev.id },
        'ChangeRecordVerified',
      );
      return row;
    });
  }

  rollback(ctx: ActorCtx, id: string, expected: number, input: In<typeof ChangeRecordRollback>) {
    return this.transition(ctx, id, expected, 'rolled_back', async (trx, r) => {
      if (input.deploymentId) {
        const d = await trx
          .selectFrom('deployments')
          .select(['id', 'company_id', 'rolls_back_deployment_id'])
          .where('id', '=', input.deploymentId)
          .executeTakeFirst();
        if (!d || d.company_id !== r.company_id)
          throw new DomainError('validation_failed', 'deploymentId is not a deployment here.', {
            errors: [{ path: 'deploymentId', message: 'not found in this company' }],
          });
        if (!d.rolls_back_deployment_id)
          throw new DomainError(
            'conflict',
            'The deployment named by a rollback must be a rollback deployment.',
          );
      }
      const row = await trx
        .updateTable('change_records')
        .set({
          status: 'rolled_back',
          rolled_back_by: ctx.scope.userId,
          rolled_back_at: new Date(),
          rollback_reason: input.reason,
          rollback_deployment_id: input.deploymentId ?? null,
        })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'change_record.rolled_back',
        row,
        { deploymentId: input.deploymentId ?? null },
        'ChangeRecordRolledBack',
      );
      return row;
    });
  }
}
