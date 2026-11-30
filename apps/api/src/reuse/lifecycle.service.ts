import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Kysely, Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  ConsumerMigrationComplete,
  ConsumerMigrationUpdate,
  InterfaceVersionDeprecate,
  MigrationPlan,
  MigrationPlanApprove,
  RetireExceptionTarget,
  VersionDeprecation,
} from '@aicos/contracts';
import { canonicalJson, DomainError, type Role, type TaskState } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
export interface Ctx {
  scope: TenantScope;
  correlationId: string;
  role: Role;
}
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const iso = (d: Date | null) => (d ? d.toISOString() : null);
const isManager = (r: Role) => r === 'owner' || r === 'admin';
const stale = (v: number) =>
  new DomainError('precondition_failed', 'The record changed since you loaded it.', {
    etag: `"${v}"`,
  });
/** Accepted work is done and cancelled work is withdrawn: neither keeps a task waiting. */
const NON_BLOCKING: TaskState[] = ['accepted', 'cancelled'];
export const RETIRE_EXCEPTION_ACTION = 'contract.retire_exception';
const changed = (u: { numUpdatedRows: bigint }) => {
  if (Number(u.numUpdatedRows) !== 1)
    throw new DomainError('precondition_failed', 'The version changed concurrently. Reload.');
};
/** The lifecycle guard refuses a transition that a concurrent change made illegal. */
const lifecycleConflict = (e: unknown): never => {
  if ((e as { code?: string }).code === '23514')
    throw new DomainError('conflict', 'The version’s lifecycle changed concurrently. Reload.');
  throw e;
};

/**
 * Opens a consumer migration and a migration task in the consumer's project for each active,
 * non-candidate edge on a deprecated version (all of them, or only `edgeIds`). Used by
 * deprecation and when a consumer declares a dependency on an already deprecated version.
 */
export async function openMigrations(
  trx: Trx,
  scope: TenantScope,
  versionId: string,
  edgeIds: string[] | null,
  reason: string,
): Promise<number> {
  const v = await trx
    .selectFrom('interface_versions as v')
    .innerJoin('interfaces as i', 'i.id', 'v.interface_id')
    .leftJoin('interface_versions as r', 'r.id', 'v.replacement_version_id')
    .select([
      'v.company_id',
      'v.semantic_version',
      'v.sunset_date',
      'v.lifecycle',
      'i.name as interface_name',
      'r.semantic_version as replacement',
    ])
    .where('v.id', '=', versionId)
    .executeTakeFirst();
  if (!v || v.lifecycle !== 'deprecated') return 0;
  let q = trx
    .selectFrom('dependency_edges as e')
    .innerJoin('applications as a', 'a.id', 'e.consumer_application_id')
    .select(['e.id', 'e.consumer_application_id', 'e.environment', 'a.name', 'a.owning_project_id'])
    .where('e.interface_version_id', '=', versionId)
    .where('e.retired_at', 'is', null)
    .where('e.provenance', '<>', 'inferred_candidate');
  if (edgeIds) {
    if (!edgeIds.length) return 0;
    q = q.where('e.id', 'in', edgeIds);
  }
  const edges = await q.orderBy('a.name').execute();
  const target = v.replacement
    ? `${v.interface_name} ${v.replacement}`
    : `a supported version of ${v.interface_name}`;
  for (const e of edges) {
    const t = await trx
      .insertInto('tasks')
      .values({
        tenant_id: scope.tenantId,
        company_id: v.company_id,
        project_id: e.owning_project_id,
        title: `Migrate ${e.name} off ${v.interface_name} ${v.semantic_version}`.slice(0, 300),
        description:
          `${v.interface_name} ${v.semantic_version} is deprecated and will be retired after ${v.sunset_date ?? 'its sunset date'}. Move ${e.name} (${e.environment}) to ${target}.\n\nReason: ${reason}`.slice(
            0,
            10_000,
          ),
        acceptance_criteria: JSON.stringify([
          `${e.name} no longer calls ${v.interface_name} ${v.semantic_version} in ${e.environment}`,
          `Consumer contract tests pass against ${target}`,
        ]),
        assignee_agent_id: null,
        source: 'change_proposal',
        source_ref: `interface_version:${versionId}`,
        created_by: scope.userId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('consumer_migrations')
      .values({
        tenant_id: scope.tenantId,
        company_id: v.company_id,
        interface_version_id: versionId,
        edge_id: e.id,
        consumer_application_id: e.consumer_application_id,
        owning_project_id: e.owning_project_id,
        migration_task_id: t.id,
        status_reason: null,
        exception_approval_id: null,
        migrated_at: null,
      })
      .execute();
  }
  return edges.length;
}

/**
 * Consumers that still depend on a version: unmigrated consumer migrations plus active,
 * non-candidate edges on it. Sorted, distinct application ids.
 */
export async function unmigratedConsumers(trx: Trx, versionId: string): Promise<string[]> {
  const [migrations, edges] = await Promise.all([
    trx
      .selectFrom('consumer_migrations')
      .select('consumer_application_id')
      .where('interface_version_id', '=', versionId)
      .where('status', 'not in', ['migrated', 'removed'])
      .execute(),
    trx
      .selectFrom('dependency_edges')
      .select('consumer_application_id')
      .where('interface_version_id', '=', versionId)
      .where('retired_at', 'is', null)
      .where('provenance', '<>', 'inferred_candidate')
      .execute(),
  ]);
  return [...new Set([...migrations, ...edges].map((r) => r.consumer_application_id))].sort();
}

/** The exact `contract.retire_exception` target for a version's current state (ADR-0039). */
export async function retireExceptionTarget(
  trx: Trx,
  versionId: string,
): Promise<In<typeof RetireExceptionTarget>> {
  return {
    interfaceVersionId: versionId,
    unmigratedConsumerApplicationIds: await unmigratedConsumers(trx, versionId),
  };
}

/** Same digest the approvals registry binds (sha256 of canonical JSON). */
export const targetDigest = (target: unknown) =>
  `sha256:${createHash('sha256').update(canonicalJson(target)).digest('hex')}`;

/**
 * Multi-stage deprecation of interface versions (CAP-015) and migration plans for breaking
 * changes (LIF-008). Deprecation creates one consumer migration (and a migration task in the
 * consumer's project) per active consumer edge; retirement is refused while any consumer is not
 * migrated, unless an executed `contract.retire_exception` approval names exactly the version and
 * the consumers left behind. Retired versions take no new consumers or grants (also enforced in
 * the database).
 */
@Injectable()
export class LifecycleService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  private async version(trx: Trx, id: string, lock = false) {
    const q = trx
      .selectFrom('interface_versions as v')
      .innerJoin('interfaces as i', 'i.id', 'v.interface_id')
      .select([
        'v.id',
        'v.company_id',
        'v.application_id',
        'v.interface_id',
        'v.semantic_version',
        'v.lifecycle',
        'v.deprecated_at',
        'v.sunset_date',
        'v.replacement_version_id',
        'v.retired_at',
        'v.lifecycle_version',
        'i.name as interface_name',
      ])
      .where('v.id', '=', id);
    // Serializes deprecate/retire on one version: the second waits and then sees the new version.
    const v = await (lock ? q.forUpdate('v') : q).executeTakeFirst();
    if (!v) throw notFound();
    return v;
  }

  private async view(trx: Trx, id: string): Promise<In<typeof VersionDeprecation>> {
    const v = await this.version(trx, id);
    const rows = await trx
      .selectFrom('consumer_migrations as m')
      .innerJoin('applications as a', 'a.id', 'm.consumer_application_id')
      .innerJoin('tasks as t', 't.id', 'm.migration_task_id')
      .innerJoin('dependency_edges as e', 'e.id', 'm.edge_id')
      .select([
        'm.id',
        'm.edge_id',
        'm.consumer_application_id',
        'a.name',
        'm.owning_project_id',
        'e.environment',
        'm.migration_task_id',
        't.state as task_state',
        'm.status',
        'm.status_reason',
        'm.exception_approval_id',
        'm.migrated_at',
        'm.version',
      ])
      .where('m.interface_version_id', '=', id)
      .orderBy('a.name')
      .orderBy('e.environment')
      .orderBy('m.id')
      .execute();
    const completions = rows.length
      ? await trx
          .selectFrom('consumer_migration_completions as c')
          .innerJoin('evidence_records as ev', 'ev.id', 'c.evidence_id')
          .leftJoin('interface_versions as r', 'r.id', 'c.replacement_version_id')
          .select([
            'c.consumer_migration_id',
            'c.outcome',
            'c.environment',
            'c.replacement_version_id',
            'r.semantic_version as replacement_semver',
            'c.replacement_edge_id',
            'c.evidence_id',
            'ev.evidence_type',
            'ev.origin',
            'ev.artifact_uri',
            'c.reason',
            'c.completed_by',
            'c.created_at',
          ])
          .where('c.interface_version_id', '=', id)
          .execute()
      : [];
    const completionOf = (migrationId: string) => {
      const c = completions.find((x) => x.consumer_migration_id === migrationId);
      return c
        ? {
            outcome: c.outcome,
            environment: c.environment,
            replacementVersionId: c.replacement_version_id,
            replacementSemanticVersion: c.replacement_semver,
            replacementEdgeId: c.replacement_edge_id,
            evidenceId: c.evidence_id,
            evidenceType: c.evidence_type as 'consumer_test' | 'verification',
            evidenceOrigin: c.origin,
            evidenceArtifactUri: c.artifact_uri,
            reason: c.reason,
            completedBy: c.completed_by,
            completedAt: c.created_at.toISOString(),
          }
        : null;
    };
    return {
      interfaceVersionId: v.id,
      interfaceId: v.interface_id,
      semanticVersion: v.semantic_version,
      lifecycle: v.lifecycle,
      deprecatedAt: iso(v.deprecated_at),
      sunsetDate: v.sunset_date,
      replacementVersionId: v.replacement_version_id,
      retiredAt: iso(v.retired_at),
      lifecycleVersion: v.lifecycle_version,
      migrations: rows.map((m) => ({
        id: m.id,
        interfaceVersionId: v.id,
        edgeId: m.edge_id,
        consumerApplicationId: m.consumer_application_id,
        consumerName: m.name,
        owningProjectId: m.owning_project_id,
        environment: m.environment,
        migrationTaskId: m.migration_task_id,
        migrationTaskState: m.task_state,
        status: m.status,
        statusReason: m.status_reason,
        exceptionApprovalId: m.exception_approval_id,
        migratedAt: iso(m.migrated_at),
        completion: completionOf(m.id),
        version: m.version,
      })),
      unmigratedConsumerApplicationIds:
        v.lifecycle === 'retired' ? [] : await unmigratedConsumers(trx, id),
    };
  }

  private audit(
    trx: Trx,
    ctx: Pick<Ctx, 'scope' | 'correlationId'>,
    action: string,
    type: string,
    id: string,
    metadata: Record<string, unknown>,
    event: string,
  ) {
    return recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action,
      resourceType: type,
      resourceId: id,
      metadata,
      event: { type: event, version: 1, payload: { id, ...metadata } },
    });
  }

  async get(scope: TenantScope, id: string) {
    return withTenantTx(this.db, scope, (trx) => this.view(trx, id));
  }

  // ------------------------------------------------------------------ deprecate (CAP-015)
  async deprecate(
    ctx: Ctx,
    id: string,
    expected: number,
    input: In<typeof InterfaceVersionDeprecate>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const v = await this.version(trx, id, true);
      if (!isManager(ctx.role))
        throw new DomainError('forbidden', 'Deprecation is decided by an owner or admin.');
      if (v.lifecycle_version !== expected) throw stale(v.lifecycle_version);
      if (v.lifecycle !== 'active')
        throw new DomainError('conflict', `This version is already ${v.lifecycle}.`);
      if (input.sunsetDate <= new Date().toISOString().slice(0, 10))
        throw new DomainError('validation_failed', 'The sunset date must be in the future.', {
          errors: [{ path: 'sunsetDate', message: 'must be after today' }],
        });
      let replacement: { semantic_version: string } | undefined;
      if (input.replacementVersionId) {
        replacement = await trx
          .selectFrom('interface_versions')
          .select(['semantic_version'])
          .where('id', '=', input.replacementVersionId)
          .where('interface_id', '=', v.interface_id)
          .where('lifecycle', '=', 'active')
          .where('id', '<>', id)
          .executeTakeFirst();
        if (!replacement)
          throw new DomainError(
            'validation_failed',
            'The replacement must be another active version of the same interface.',
            {
              errors: [{ path: 'replacementVersionId', message: 'not an active sibling version' }],
            },
          );
      }
      await trx
        .updateTable('interface_versions')
        .set({
          lifecycle: 'deprecated',
          deprecated_at: new Date(),
          sunset_date: input.sunsetDate,
          replacement_version_id: input.replacementVersionId ?? null,
        })
        .where('id', '=', id)
        .where('lifecycle_version', '=', expected)
        .executeTakeFirst()
        .then(changed)
        .catch(lifecycleConflict);
      const migrations = await openMigrations(trx, ctx.scope, id, null, input.reason);
      await this.audit(
        trx,
        ctx,
        'interface_version.deprecated',
        'interface_version',
        id,
        {
          sunsetDate: input.sunsetDate,
          replacementVersionId: input.replacementVersionId ?? null,
          migrations,
          reason: input.reason,
        },
        'InterfaceVersionDeprecated',
      );
      return this.view(trx, id);
    });
  }

  // ------------------------------------------------------------------ consumer migration progress
  /**
   * A consumer team reports progress. Closing a migration (and retiring the old edge) needs the
   * completion form (`complete`, ADR-0077): an accepted task alone does not show which
   * replacement the consumer runs.
   */
  async updateMigration(
    ctx: Ctx,
    id: string,
    expected: number,
    input: In<typeof ConsumerMigrationUpdate>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const m = await trx
        .selectFrom('consumer_migrations as m')
        .innerJoin('tasks as t', 't.id', 'm.migration_task_id')
        .innerJoin('interface_versions as v', 'v.id', 'm.interface_version_id')
        .select([
          'm.id',
          'm.status',
          'm.version',
          'm.edge_id',
          'm.interface_version_id',
          'v.lifecycle',
        ])
        .where('m.id', '=', id)
        .executeTakeFirst();
      if (!m) throw notFound();
      if (m.version !== expected) throw stale(m.version);
      if (m.lifecycle === 'retired')
        throw new DomainError('conflict', 'The version is retired; its migrations are closed.');
      if (m.status !== 'pending' && m.status !== 'in_progress')
        throw new DomainError('conflict', `This migration is already ${m.status}.`);
      if (m.status !== 'pending')
        throw new DomainError('conflict', 'This migration is already in progress.');
      await trx
        .updateTable('consumer_migrations')
        .set({ status: input.status, status_reason: input.reason })
        .where('id', '=', id)
        .where('version', '=', m.version)
        .executeTakeFirst()
        .then(changed);
      await this.audit(
        trx,
        ctx,
        `consumer_migration.${input.status}`,
        'consumer_migration',
        id,
        { interfaceVersionId: m.interface_version_id, reason: input.reason },
        'ConsumerMigrationChanged',
      );
      return this.view(trx, m.interface_version_id);
    });
  }

  // ------------------------------------------------------------------ migration completion (ADR-0077)
  /**
   * Closes one consumer migration and retires its old edge in one transaction. `migrated` needs
   * the accepted migration task, a live pin of the same consumer and environment on an active
   * sibling version, and passing consumer-test evidence taken in that environment; `removed`
   * needs the task closed, no other pin on the interface in that environment, and cited evidence
   * that the consumer stopped using it. Locks: the deprecated version (shared, so retirement
   * waits for the completion and then counts it), the replacement version (shared, so it cannot
   * be deprecated underneath) and the migration row.
   */
  async complete(
    ctx: Ctx,
    id: string,
    expected: number,
    input: In<typeof ConsumerMigrationComplete>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const head = await trx
        .selectFrom('consumer_migrations')
        .select('interface_version_id')
        .where('id', '=', id)
        .executeTakeFirst();
      if (!head) throw notFound();
      const old = await trx
        .selectFrom('interface_versions as v')
        .innerJoin('interfaces as i', 'i.id', 'v.interface_id')
        .select(['v.id', 'v.interface_id', 'v.semantic_version', 'v.lifecycle', 'i.name'])
        .where('v.id', '=', head.interface_version_id)
        .forShare('v')
        .executeTakeFirstOrThrow();
      const m = await trx
        .selectFrom('consumer_migrations as m')
        .innerJoin('tasks as t', 't.id', 'm.migration_task_id')
        .innerJoin('dependency_edges as e', 'e.id', 'm.edge_id')
        .innerJoin('applications as a', 'a.id', 'm.consumer_application_id')
        .select([
          'm.id',
          'm.company_id',
          'm.status',
          'm.version',
          'm.edge_id',
          'm.consumer_application_id',
          'a.name as consumer_name',
          'e.environment',
          't.state as task_state',
          't.title as task_title',
        ])
        .where('m.id', '=', id)
        .forUpdate('m')
        .executeTakeFirstOrThrow();
      if (m.version !== expected) throw stale(m.version);
      if (old.lifecycle === 'retired')
        throw new DomainError('conflict', 'The version is retired; its migrations are closed.');
      if (m.status !== 'pending' && m.status !== 'in_progress')
        throw new DomainError('conflict', `This migration is already ${m.status}.`);
      const invalid = (path: string, message: string, detail: string) =>
        new DomainError('validation_failed', detail, { errors: [{ path, message }] });
      if (input.consumerApplicationId !== m.consumer_application_id)
        throw invalid(
          'consumerApplicationId',
          'not this migration’s consumer',
          `This migration is for ${m.consumer_name}, not the consumer named.`,
        );
      if (input.environment !== m.environment)
        throw invalid(
          'environment',
          `must be ${m.environment}`,
          `This migration is for ${m.consumer_name} in ${m.environment}, not ${input.environment}.`,
        );
      if (input.evidence.environment !== m.environment)
        throw invalid(
          'evidence.environment',
          `must be ${m.environment}, where the dependency being retired is`,
          `The evidence was taken in ${input.evidence.environment}; the dependency being retired is in ${m.environment}.`,
        );
      const taskState = m.task_state.replace(/_/g, ' ');
      let replacement: { id: string; semantic_version: string; edge_id: string } | null = null;
      if (input.outcome === 'migrated') {
        if (m.task_state !== 'accepted')
          throw new DomainError(
            'conflict',
            `The migration task "${m.task_title}" must be accepted first (it is ${taskState}).`,
          );
        const r = await trx
          .selectFrom('interface_versions')
          .select(['id', 'semantic_version', 'lifecycle'])
          .where('id', '=', input.replacementVersionId)
          .where('interface_id', '=', old.interface_id)
          .where('id', '<>', old.id)
          .forShare()
          .executeTakeFirst();
        if (!r)
          throw invalid(
            'replacementVersionId',
            'not another version of this interface',
            `The replacement must be another version of ${old.name}.`,
          );
        if (r.lifecycle !== 'active')
          throw new DomainError(
            'conflict',
            `${old.name} ${r.semantic_version} is ${r.lifecycle}; migrate onto an active version.`,
          );
        const pin = await trx
          .selectFrom('dependency_edges')
          .select('id')
          .where('consumer_application_id', '=', m.consumer_application_id)
          .where('interface_version_id', '=', r.id)
          .where('environment', '=', m.environment)
          .where('retired_at', 'is', null)
          .where('provenance', '<>', 'inferred_candidate')
          .orderBy('created_at')
          .forShare()
          .executeTakeFirst();
        if (!pin)
          throw new DomainError(
            'conflict',
            `${m.consumer_name} does not depend on ${old.name} ${r.semantic_version} in ${m.environment}. Record that dependency first.`,
          );
        if (input.evidence.result !== 'passed')
          throw new DomainError(
            'conflict',
            'Consumer tests failed against the replacement; a migration completes on passing tests only.',
          );
        replacement = { id: r.id, semantic_version: r.semantic_version, edge_id: pin.id };
      } else {
        if (m.task_state !== 'accepted' && m.task_state !== 'cancelled')
          throw new DomainError(
            'conflict',
            `The migration task "${m.task_title}" must be accepted or cancelled first (it is ${taskState}).`,
          );
        const pins = await trx
          .selectFrom('dependency_edges as d')
          .innerJoin('interface_versions as v', 'v.id', 'd.interface_version_id')
          .select('v.semantic_version')
          .where('d.consumer_application_id', '=', m.consumer_application_id)
          .where('d.environment', '=', m.environment)
          .where('v.interface_id', '=', old.interface_id)
          .where('d.id', '<>', m.edge_id)
          .where('d.retired_at', 'is', null)
          .where('d.provenance', '<>', 'inferred_candidate')
          .orderBy('v.semantic_version')
          .execute();
        if (pins.length)
          throw new DomainError(
            'conflict',
            `${m.consumer_name} still depends on ${old.name} ${pins.map((x) => x.semantic_version).join(', ')} in ${m.environment}; complete it as migrated instead.`,
          );
      }
      const summary = {
        ...input.evidence.summary,
        outcome: input.outcome,
        environment: m.environment,
        consumerApplicationId: m.consumer_application_id,
        interfaceVersionId: old.id,
        ...(input.outcome === 'migrated'
          ? { result: input.evidence.result, replacementVersionId: input.replacementVersionId }
          : {}),
      };
      const evidence = await trx
        .insertInto('evidence_records')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: m.company_id,
          subject_type: 'dependency_edge',
          subject_id: m.edge_id,
          evidence_type: input.outcome === 'migrated' ? 'consumer_test' : 'verification',
          origin: input.evidence.origin,
          artifact_uri: input.evidence.artifactUri,
          content_sha256: input.evidence.contentSha256,
          summary: JSON.stringify(summary),
          verifier_id: ctx.scope.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('consumer_migration_completions')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: m.company_id,
          consumer_migration_id: m.id,
          interface_version_id: old.id,
          retired_edge_id: m.edge_id,
          consumer_application_id: m.consumer_application_id,
          environment: m.environment,
          outcome: input.outcome,
          replacement_version_id: replacement?.id ?? null,
          replacement_edge_id: replacement?.edge_id ?? null,
          evidence_id: evidence.id,
          reason: input.reason,
          completed_by: ctx.scope.userId,
        })
        .execute();
      const now = new Date();
      await trx
        .updateTable('consumer_migrations')
        .set({ status: input.outcome, status_reason: input.reason, migrated_at: now })
        .where('id', '=', id)
        .where('version', '=', m.version)
        .executeTakeFirst()
        .then(changed);
      await trx
        .updateTable('dependency_edges')
        .set({ retired_at: now })
        .where('id', '=', m.edge_id)
        .where('retired_at', 'is', null)
        .execute();
      await this.audit(
        trx,
        ctx,
        `consumer_migration.${input.outcome}`,
        'consumer_migration',
        id,
        {
          interfaceVersionId: old.id,
          consumerApplicationId: m.consumer_application_id,
          environment: m.environment,
          retiredEdgeId: m.edge_id,
          replacementVersionId: replacement?.id ?? null,
          replacementEdgeId: replacement?.edge_id ?? null,
          evidenceId: evidence.id,
          reason: input.reason,
        },
        'ConsumerMigrationCompleted',
      );
      return this.view(trx, old.id);
    });
  }

  // ------------------------------------------------------------------ retire (CAP-015)
  async retire(ctx: Ctx, id: string, expected: number, reason: string) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const v = await this.version(trx, id, true);
      if (!isManager(ctx.role))
        throw new DomainError('forbidden', 'Retirement is decided by an owner or admin.');
      if (v.lifecycle_version !== expected) throw stale(v.lifecycle_version);
      if (v.lifecycle !== 'deprecated')
        throw new DomainError(
          'conflict',
          v.lifecycle === 'retired'
            ? 'This version is already retired.'
            : 'Deprecate the version (with a sunset date and consumer migrations) before retiring it.',
        );
      const target = await retireExceptionTarget(trx, id);
      let exceptionId: string | null = null;
      if (target.unmigratedConsumerApplicationIds.length) {
        const ok = await trx
          .selectFrom('approval_requests')
          .select('id')
          .where('company_id', '=', v.company_id)
          .where('action', '=', RETIRE_EXCEPTION_ACTION)
          .where('status', '=', 'executed')
          .where('target_digest', '=', targetDigest(target))
          .orderBy('executed_at', 'desc')
          .executeTakeFirst();
        if (!ok)
          throw new DomainError(
            'conflict',
            `${target.unmigratedConsumerApplicationIds.length} consumer(s) have not migrated off ${v.semantic_version}. Retire after they migrate, or with an executed contract.retire_exception approval for exactly these consumers.`,
          );
        exceptionId = ok.id;
      }
      await trx
        .updateTable('interface_versions')
        .set({ lifecycle: 'retired', retired_at: new Date() })
        .where('id', '=', id)
        .where('lifecycle_version', '=', expected)
        .executeTakeFirst()
        .then(changed)
        .catch(lifecycleConflict);
      await this.audit(
        trx,
        ctx,
        'interface_version.retired',
        'interface_version',
        id,
        {
          reason,
          exceptionApprovalId: exceptionId,
          unmigratedConsumerApplicationIds: target.unmigratedConsumerApplicationIds,
        },
        'InterfaceVersionRetired',
      );
      return this.view(trx, id);
    });
  }

  // ------------------------------------------------------------------ migration plans (LIF-008)
  private async plan(trx: Trx, proposalId: string): Promise<In<typeof MigrationPlan>> {
    const p = await trx
      .selectFrom('change_proposals')
      .selectAll()
      .where('id', '=', proposalId)
      .executeTakeFirst();
    if (!p) throw notFound();
    const consumers = p.known_consumers;
    const appIds = [...new Set(consumers.map((c) => c.consumerApplicationId))];
    const projectIds = [...new Set(consumers.map((c) => c.owningProjectId))];
    const taskIds = consumers.flatMap((c) => (c.migrationTaskId ? [c.migrationTaskId] : []));
    const [repos, projects, tasks, waits] = await Promise.all([
      appIds.length
        ? trx
            .selectFrom('repositories')
            .select(['id', 'application_id', 'source_uri', 'default_branch'])
            .where('application_id', 'in', appIds)
            .orderBy('source_uri')
            .orderBy('id')
            .execute()
        : [],
      projectIds.length
        ? trx.selectFrom('projects').select(['id', 'name']).where('id', 'in', projectIds).execute()
        : [],
      taskIds.length
        ? trx
            .selectFrom('tasks')
            .select(['id', 'title', 'state'])
            .where('id', 'in', taskIds)
            .execute()
        : [],
      taskIds.length
        ? trx
            .selectFrom('task_dependencies as d')
            .innerJoin('tasks as o', 'o.id', 'd.depends_on_task_id')
            .select(['d.task_id', 'o.id', 'o.title', 'o.state'])
            .where('d.task_id', 'in', taskIds)
            .where('o.state', 'not in', NON_BLOCKING)
            .orderBy('o.id')
            .execute()
        : [],
    ]);
    const statusOf = (state: string | undefined) =>
      state === undefined
        ? ('not_required' as const)
        : state === 'accepted'
          ? ('migrated' as const)
          : state === 'cancelled'
            ? ('cancelled' as const)
            : state === 'running' || state === 'in_review'
              ? ('in_progress' as const)
              : ('pending' as const);
    return {
      proposalId: p.id,
      proposalStatus: p.status,
      proposedBy: p.proposed_by,
      approvedBy: p.plan_approved_by,
      approvedAt: iso(p.plan_approved_at),
      approvalReason: p.plan_approval_reason,
      version: p.version,
      items: consumers.map((c) => {
        const t = c.migrationTaskId ? tasks.find((x) => x.id === c.migrationTaskId) : undefined;
        return {
          consumerApplicationId: c.consumerApplicationId,
          consumerName: c.consumerName,
          owningProjectId: c.owningProjectId,
          owningProjectName: projects.find((x) => x.id === c.owningProjectId)?.name ?? '',
          environment: c.environment,
          repositories: repos
            .filter((r) => r.application_id === c.consumerApplicationId)
            .map((r) => ({ id: r.id, sourceUri: r.source_uri, defaultBranch: r.default_branch })),
          migrationTask: t ? { id: t.id, title: t.title, state: t.state } : null,
          requiredContractTests: t
            ? [
                `${c.consumerName} consumer contract tests pass against ${p.candidate_semantic_version} (${p.candidate_digest.slice(0, 19)})`,
              ]
            : [],
          status: statusOf(t?.state),
          waitingOn: waits
            .filter((w) => w.task_id === t?.id)
            .map((w) => ({ id: w.id, title: w.title, state: w.state })),
        };
      }),
    };
  }

  async migrationPlan(scope: TenantScope, proposalId: string) {
    return withTenantTx(this.db, scope, (trx) => this.plan(trx, proposalId));
  }

  /**
   * Approves the migration plan (LIF-008): someone other than the proposer. Migration tasks move
   * from proposed to ready only when nothing else they depend on is unaccepted (ORG-003).
   */
  async approvePlan(
    ctx: Ctx,
    proposalId: string,
    expected: number,
    input: In<typeof MigrationPlanApprove>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const p = await trx
        .selectFrom('change_proposals')
        .selectAll()
        .where('id', '=', proposalId)
        .forUpdate()
        .executeTakeFirst();
      if (!p) throw notFound();
      if (p.version !== expected) throw stale(p.version);
      if (p.proposed_by === ctx.scope.userId)
        throw new DomainError(
          'forbidden',
          'The person who proposed the change cannot approve its migration plan.',
        );
      if (!isManager(ctx.role))
        throw new DomainError('forbidden', 'A migration plan is approved by an owner or admin.');
      if (p.plan_approved_by)
        throw new DomainError('conflict', 'The migration plan is already approved.');
      if (p.status === 'rejected' || p.status === 'superseded')
        throw new DomainError('conflict', `The change proposal is ${p.status}.`);
      await trx
        .updateTable('change_proposals')
        .set({
          plan_approved_by: ctx.scope.userId,
          plan_approved_at: new Date(),
          plan_approval_reason: input.reason,
        })
        .where('id', '=', proposalId)
        .where('version', '=', p.version)
        .executeTakeFirst()
        .then(changed);
      const moved: string[] = [];
      const waiting: string[] = [];
      for (const c of p.known_consumers) {
        if (!c.migrationTaskId) continue;
        const open = await trx
          .selectFrom('task_dependencies as d')
          .innerJoin('tasks as o', 'o.id', 'd.depends_on_task_id')
          .select('o.id')
          .where('d.task_id', '=', c.migrationTaskId)
          .where('o.state', 'not in', NON_BLOCKING)
          .executeTakeFirst();
        if (open) {
          waiting.push(c.migrationTaskId);
          continue;
        }
        const r = await trx
          .updateTable('tasks')
          .set({ state: 'ready' })
          .where('id', '=', c.migrationTaskId)
          .where('state', '=', 'proposed')
          .executeTakeFirst();
        if (Number(r.numUpdatedRows) === 0) continue;
        await trx
          .insertInto('task_transitions')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: p.company_id,
            task_id: c.migrationTaskId,
            from_state: 'proposed',
            to_state: 'ready',
            actor_type: 'human',
            actor_id: ctx.scope.userId,
            reason: `migration plan approved: ${input.reason}`.slice(0, 2000),
            run_id: null,
            correlation_id: ctx.correlationId,
          })
          .execute();
        moved.push(c.migrationTaskId);
      }
      await this.audit(
        trx,
        ctx,
        'change_proposal.plan_approved',
        'change_proposal',
        proposalId,
        { reason: input.reason, readyTasks: moved, waitingTasks: waiting },
        'MigrationPlanApproved',
      );
      return this.plan(trx, proposalId);
    });
  }
}
