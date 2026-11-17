import { Inject, Injectable } from '@nestjs/common';
import type { Kysely, Selectable, Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  CapabilityAction,
  CapabilityRequest,
  CapabilityRequestCreate,
  ConsumerVerification,
  ProviderDelivery,
} from '@aicos/contracts';
import { DomainError, type Role } from '@aicos/domain';
import {
  isUniqueViolation,
  withTenantTx,
  type CapabilityRequestsTable,
  type CapabilityState,
  type DB as Schema,
  type TenantScope,
} from '@aicos/database';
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

/**
 * Consumer-driven, provider-owned capability enhancement (PRD §10B, SAD §13.2A, ADR-015).
 * Team B states the outcome; Team A (the provider application's owning project) decides and
 * delivers; Team B's work stays blocked until a verified provider delivery; only Team B's
 * passing verification closes the request. Nobody approves their own side of the exchange.
 */
@Injectable()
export class CapabilityService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  private async load(trx: Trx, id: string): Promise<In<typeof CapabilityRequest>> {
    const r = await trx
      .selectFrom('capability_requests')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!r) throw notFound();
    const blocked = await trx
      .selectFrom('capability_request_links as l')
      .innerJoin('tasks as t', 't.id', 'l.blocked_task_id')
      .select(['t.id', 't.title', 't.state'])
      .where('l.request_id', '=', id)
      .execute();
    const decisions = await trx
      .selectFrom('capability_decisions')
      .selectAll()
      .where('request_id', '=', id)
      .orderBy('created_at')
      .execute();
    return {
      id: r.id,
      requesterProjectId: r.requester_project_id,
      consumerApplicationId: r.consumer_application_id,
      providerApplicationId: r.provider_application_id,
      providerProjectId: r.provider_project_id,
      title: r.title,
      requestedOutcome: r.requested_outcome,
      acceptanceCriteria: r.acceptance_criteria,
      inspectedVersionIds: r.inspected_version_ids,
      gapEvidence: r.gap_evidence,
      targetEnvironment: r.target_environment,
      dataClassification: r.data_classification,
      priority: r.priority,
      state: r.state,
      providerTaskId: r.provider_task_id,
      deliveredVersionId: r.delivered_version_id,
      alternativeVersionId: r.alternative_version_id,
      escalatedAt: iso(r.escalated_at),
      requestedBy: r.requested_by,
      blockedTasks: blocked.map((b) => ({ id: b.id, title: b.title, state: b.state })),
      decisions: decisions.map((d) => ({
        id: d.id,
        kind: d.kind,
        actorId: d.actor_id,
        reason: d.reason,
        fromState: d.from_state,
        toState: d.to_state,
        evidenceId: d.evidence_id,
        createdAt: d.created_at.toISOString(),
      })),
      version: r.version,
      createdAt: r.created_at.toISOString(),
    };
  }

  private async move(
    trx: Trx,
    ctx: Ctx,
    r: Selectable<CapabilityRequestsTable>,
    to: CapabilityState,
    kind: string,
    reason: string,
    extra: Partial<Selectable<CapabilityRequestsTable>> = {},
    evidenceId: string | null = null,
  ) {
    await trx
      .updateTable('capability_requests')
      .set({ state: to, ...(extra as object) })
      .where('id', '=', r.id)
      .where('version', '=', r.version)
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('capability_decisions')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: r.company_id,
        request_id: r.id,
        kind,
        actor_id: ctx.scope.userId,
        reason,
        from_state: r.state,
        to_state: to,
        evidence_id: evidenceId,
      })
      .execute();
    await recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action: `capability_request.${kind}`,
      resourceType: 'capability_request',
      resourceId: r.id,
      metadata: { from: r.state, to, reason },
      event: {
        type: 'CapabilityRequestChanged',
        version: 1,
        payload: { requestId: r.id, from: r.state, to, kind },
      },
    });
  }

  /** Task state change performed on behalf of the cross-team workflow (audited as the actor). */
  private async setTask(
    trx: Trx,
    ctx: Ctx,
    taskId: string,
    companyId: string,
    from: string,
    to: string,
    reason: string,
  ) {
    const r = await trx
      .updateTable('tasks')
      .set({ state: to as never })
      .where('id', '=', taskId)
      .where('state', '=', from as never)
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) return;
    await trx
      .insertInto('task_transitions')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: companyId,
        task_id: taskId,
        from_state: from as never,
        to_state: to as never,
        actor_type: 'human',
        actor_id: ctx.scope.userId,
        reason,
        run_id: null,
        correlation_id: ctx.correlationId,
      })
      .execute();
  }

  // -------------------------------------------------------------------- create (CAP-001..003, 005)
  async create(
    ctx: Ctx,
    companyId: string,
    input: In<typeof CapabilityRequestCreate>,
    outer?: Trx,
  ) {
    const run = async (trx: Trx) => {
      const [consumer, provider, project] = await Promise.all([
        trx
          .selectFrom('applications')
          .selectAll()
          .where('id', '=', input.consumerApplicationId)
          .executeTakeFirst(),
        trx
          .selectFrom('applications')
          .selectAll()
          .where('id', '=', input.providerApplicationId)
          .executeTakeFirst(),
        trx
          .selectFrom('projects')
          .select(['id', 'company_id'])
          .where('id', '=', input.requesterProjectId)
          .executeTakeFirst(),
      ]);
      if (
        !consumer ||
        !provider ||
        !project ||
        consumer.company_id !== companyId ||
        provider.company_id !== companyId ||
        project.company_id !== companyId
      )
        throw notFound();
      if (consumer.owning_project_id !== project.id)
        throw new DomainError(
          'forbidden',
          'The requesting project must own the consuming application.',
        );
      if (provider.owning_project_id === project.id)
        throw new DomainError(
          'validation_failed',
          'The provider is owned by the same project; this is not a cross-team request.',
        );
      // CAP-001: the gap must be stated against what was actually inspected.
      if (input.inspectedVersionIds.length) {
        const versions = await trx
          .selectFrom('interface_versions')
          .select(['id', 'application_id'])
          .where('id', 'in', input.inspectedVersionIds)
          .execute();
        if (
          versions.length !== input.inspectedVersionIds.length ||
          versions.some((v) => v.application_id !== provider.id)
        ) {
          throw new DomainError(
            'validation_failed',
            'Inspected versions must be published versions of the provider application.',
          );
        }
      }
      const tasks = input.blockedTaskIds.length
        ? await trx
            .selectFrom('tasks')
            .select(['id', 'project_id', 'state'])
            .where('id', 'in', input.blockedTaskIds)
            .execute()
        : [];
      if (
        tasks.length !== input.blockedTaskIds.length ||
        tasks.some((t) => t.project_id !== project.id)
      )
        throw new DomainError(
          'validation_failed',
          'Blocked tasks must belong to the requesting project.',
        );
      const r = await trx
        .insertInto('capability_requests')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: companyId,
          requester_project_id: project.id,
          consumer_application_id: consumer.id,
          provider_application_id: provider.id,
          // CAP-003: the owning team is resolved from the catalog, never taken from the request.
          provider_project_id: provider.owning_project_id,
          title: input.title,
          requested_outcome: input.requestedOutcome,
          acceptance_criteria: JSON.stringify(input.acceptanceCriteria),
          inspected_version_ids: input.inspectedVersionIds,
          gap_evidence: input.gapEvidence,
          target_environment: input.targetEnvironment,
          data_classification: input.dataClassification,
          priority: input.priority,
          requested_by: ctx.scope.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      for (const t of tasks) {
        await trx
          .insertInto('capability_request_links')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: companyId,
            request_id: r.id,
            blocked_task_id: t.id,
          })
          .execute();
        if (t.state === 'ready' || t.state === 'proposed') {
          if (t.state === 'proposed')
            await this.setTask(
              trx,
              ctx,
              t.id,
              companyId,
              'proposed',
              'ready',
              `scope agreed; waiting on capability request "${input.title}"`,
            );
          await this.setTask(
            trx,
            ctx,
            t.id,
            companyId,
            'ready',
            'blocked',
            `waiting for capability request "${input.title}" from the provider team`,
          );
        }
      }
      await trx
        .insertInto('capability_decisions')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: companyId,
          request_id: r.id,
          kind: 'submitted',
          actor_id: ctx.scope.userId,
          reason: input.gapEvidence,
          from_state: 'draft',
          to_state: 'submitted',
          evidence_id: null,
        })
        .execute();
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'capability_request.submitted',
        resourceType: 'capability_request',
        resourceId: r.id,
        metadata: {
          providerApplicationId: provider.id,
          providerProjectId: provider.owning_project_id,
          blockedTasks: tasks.length,
        },
        event: {
          type: 'CapabilityRequested',
          version: 1,
          payload: { requestId: r.id, providerProjectId: provider.owning_project_id },
        },
      });
      return this.load(trx, r.id);
    };
    return outer ? run(outer) : withTenantTx(this.db, ctx.scope, run);
  }

  async get(scope: TenantScope, id: string) {
    return withTenantTx(this.db, scope, (trx) => this.load(trx, id));
  }

  async list(scope: TenantScope, companyId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('companies')
          .select('id')
          .where('id', '=', companyId)
          .executeTakeFirst())
      )
        throw notFound();
      const ids = await trx
        .selectFrom('capability_requests')
        .select('id')
        .where('company_id', '=', companyId)
        .orderBy('created_at', 'desc')
        .limit(200)
        .execute();
      return { items: await Promise.all(ids.map((r) => this.load(trx, r.id))) };
    });
  }

  // -------------------------------------------------------------------- provider decisions (CAP-004, 006, 010)
  async act(ctx: Ctx, id: string, expected: number, input: In<typeof CapabilityAction>) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const r = await trx
        .selectFrom('capability_requests')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!r) throw notFound();
      if (r.version !== expected)
        throw new DomainError('precondition_failed', 'The request changed since you loaded it.', {
          etag: `"${r.version}"`,
        });
      const providerSide = input.action !== 'clarified' && input.action !== 'cancel';
      if (providerSide) {
        if (!isManager(ctx.role))
          throw new DomainError(
            'forbidden',
            'Provider decisions are made by the provider team’s owner or admin.',
          );
        if (r.requested_by === ctx.scope.userId)
          throw new DomainError(
            'forbidden',
            'The requester cannot make the provider’s decisions (CAP-010).',
          );
      } else if (input.action === 'clarified' && r.requested_by !== ctx.scope.userId) {
        throw new DomainError('forbidden', 'Only the requester can answer a clarification.');
      }
      const go = (
        to: CapabilityState,
        kind: string,
        extra: Partial<Selectable<CapabilityRequestsTable>> = {},
      ) => this.move(trx, ctx, r, to, kind, input.reason, extra);
      try {
        switch (input.action) {
          case 'triage':
            await go('triage', 'triage');
            break;
          case 'clarify':
            await go('needs_clarification', 'needs_clarification');
            break;
          case 'clarified':
            await go('triage', 'clarified');
            break;
          case 'reject':
            // A rejection never unblocks the consumer or creates a fake alternative (CAP-004).
            await go('rejected', 'rejected');
            break;
          case 'alternative': {
            if (!input.alternativeVersionId)
              throw new DomainError('validation_failed', 'alternativeVersionId is required.', {
                errors: [{ path: 'alternativeVersionId', message: 'required' }],
              });
            const v = await trx
              .selectFrom('interface_versions')
              .select(['id', 'application_id'])
              .where('id', '=', input.alternativeVersionId)
              .executeTakeFirst();
            if (!v || v.application_id !== r.provider_application_id)
              throw new DomainError(
                'validation_failed',
                'The alternative must be a published version of the provider application.',
                { errors: [{ path: 'alternativeVersionId', message: 'not a provider version' }] },
              );
            // The consumer decides whether the alternative is enough; the request is rejected-as-redirected.
            await go('rejected', 'alternative_proposed', { alternative_version_id: v.id });
            break;
          }
          case 'accept': {
            const t = await trx
              .insertInto('tasks')
              .values({
                tenant_id: ctx.scope.tenantId,
                company_id: r.company_id,
                project_id: r.provider_project_id,
                title: `Provide: ${r.title}`,
                description: `Requested by another team.\n\nOutcome: ${r.requested_outcome}\n\nGap: ${r.gap_evidence}`,
                acceptance_criteria: JSON.stringify(r.acceptance_criteria),
                assignee_agent_id: null,
                source: 'capability_request',
                source_ref: r.id,
                created_by: ctx.scope.userId,
              })
              .returning('id')
              .executeTakeFirstOrThrow();
            for (const l of await trx
              .selectFrom('capability_request_links')
              .select('blocked_task_id')
              .where('request_id', '=', r.id)
              .execute()) {
              await trx
                .insertInto('task_dependencies')
                .values({
                  tenant_id: ctx.scope.tenantId,
                  company_id: r.company_id,
                  task_id: l.blocked_task_id,
                  depends_on_task_id: t.id,
                  reason: `capability request "${r.title}"`,
                })
                .execute();
            }
            await go('accepted', 'accepted', { provider_task_id: t.id });
            break;
          }
          case 'start':
            await go('provider_in_progress', 'provider_started');
            break;
          case 'submit_review':
            await go('provider_review', 'provider_review');
            break;
          case 'rework':
            await go('provider_in_progress', 'provider_rework');
            break;
          case 'cancel':
            if (r.requested_by !== ctx.scope.userId && !isManager(ctx.role))
              throw new DomainError('forbidden', 'Only the requester or a manager can cancel.');
            await go('cancelled', 'cancelled');
            break;
        }
      } catch (e) {
        if (e instanceof Error && 'code' in e && (e as { code?: string }).code === '23514')
          throw new DomainError(
            'conflict',
            `“${input.action}” is not possible while the request is ${r.state.replace('_', ' ')}.`,
          );
        if (isUniqueViolation(e))
          throw new DomainError('conflict', 'This dependency already exists.');
        throw e;
      }
      return this.load(trx, id);
    });
  }

  /**
   * Provider publication (CAP-007): requires a published interface version of the provider
   * application, at least one piece of provider evidence (PR, tests), and an owner/admin who is
   * not the requester. Only then are the consumer's blocked tasks released.
   */
  async deliver(ctx: Ctx, id: string, expected: number, input: In<typeof ProviderDelivery>) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const r = await trx
        .selectFrom('capability_requests')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!r) throw notFound();
      if (r.version !== expected)
        throw new DomainError('precondition_failed', 'The request changed since you loaded it.', {
          etag: `"${r.version}"`,
        });
      if (!isManager(ctx.role) || r.requested_by === ctx.scope.userId)
        throw new DomainError(
          'forbidden',
          'Provider delivery is recorded by the provider team’s owner or admin, not the requester.',
        );
      if (r.state !== 'provider_review')
        throw new DomainError(
          'conflict',
          `Delivery is recorded from provider review (this request is ${r.state.replace('_', ' ')}).`,
        );
      const v = await trx
        .selectFrom('interface_versions')
        .select(['id', 'application_id', 'environments'])
        .where('id', '=', input.interfaceVersionId)
        .executeTakeFirst();
      if (!v || v.application_id !== r.provider_application_id)
        throw new DomainError(
          'validation_failed',
          'The delivered version must be a published version of the provider application.',
          { errors: [{ path: 'interfaceVersionId', message: 'not a provider version' }] },
        );
      if (!v.environments.includes(r.target_environment))
        throw new DomainError(
          'validation_failed',
          `The version is not published for ${r.target_environment}.`,
        );
      const ev = await trx
        .selectFrom('evidence_records')
        .select(['id', 'evidence_type', 'subject_type', 'subject_id'])
        .where('id', 'in', input.providerEvidenceIds)
        .where('company_id', '=', r.company_id)
        .execute();
      // Provider evidence only: the delivered contract, or records about the provider's own work.
      const providerSubjects = new Set([v.id, r.provider_task_id].filter((x): x is string => !!x));
      const prs = await trx
        .selectFrom('pull_requests as p')
        .innerJoin('repositories as rp', 'rp.id', 'p.repository_id')
        .select('p.id')
        .where('rp.application_id', '=', r.provider_application_id)
        .execute();
      for (const p of prs) providerSubjects.add(p.id);
      const runs = r.provider_task_id
        ? await trx
            .selectFrom('agent_runs')
            .select('id')
            .where('task_id', '=', r.provider_task_id)
            .execute()
        : [];
      for (const x of runs) providerSubjects.add(x.id);
      if (ev.some((e) => !providerSubjects.has(e.subject_id)))
        throw new DomainError(
          'validation_failed',
          'Provider evidence must be about the delivered version or the provider team’s own task, runs or pull requests.',
          {
            errors: [
              { path: 'providerEvidenceIds', message: 'not provider evidence for this request' },
            ],
          },
        );
      if (ev.length !== new Set(input.providerEvidenceIds).size)
        throw new DomainError(
          'validation_failed',
          'Every provider evidence id must exist in this company.',
        );
      await this.move(
        trx,
        ctx,
        r,
        'published',
        'published',
        input.reason,
        { delivered_version_id: v.id },
        ev[0]?.id ?? null,
      );
      if (r.provider_task_id) {
        const pt = await trx
          .selectFrom('tasks')
          .select(['state', 'reviewer_user_id'])
          .where('id', '=', r.provider_task_id)
          .executeTakeFirst();
        // A named reviewer accepts the provider task themselves (WORK-002); nobody accepts for them.
        const reviewerOk = !pt?.reviewer_user_id || pt.reviewer_user_id === ctx.scope.userId;
        if (pt?.state === 'in_review' && reviewerOk)
          await this.setTask(
            trx,
            ctx,
            r.provider_task_id,
            r.company_id,
            'in_review',
            'accepted',
            'provider delivery verified and published',
          );
      }
      for (const l of await trx
        .selectFrom('capability_request_links')
        .select('blocked_task_id')
        .where('request_id', '=', r.id)
        .execute()) {
        await this.setTask(
          trx,
          ctx,
          l.blocked_task_id,
          r.company_id,
          'blocked',
          'ready',
          `provider published ${r.title}; integrate and verify`,
        );
      }
      return this.load(trx, id);
    });
  }

  /**
   * Consumer verification (CAP-009): records the consumer's own evidence. Passing closes the
   * request; failing keeps it open and returns it to "published" for rework. The person who
   * recorded the provider delivery cannot verify the consumer side.
   */
  async verify(ctx: Ctx, id: string, expected: number, input: In<typeof ConsumerVerification>) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const r = await trx
        .selectFrom('capability_requests')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!r) throw notFound();
      if (r.version !== expected)
        throw new DomainError('precondition_failed', 'The request changed since you loaded it.', {
          etag: `"${r.version}"`,
        });
      if (r.state !== 'published' && r.state !== 'consumer_integration')
        throw new DomainError(
          'conflict',
          `Consumer verification needs a published capability (this request is ${r.state.replace('_', ' ')}).`,
        );
      // Consumer side only: nobody who took a provider-side decision may verify (CAP-009/010).
      const providerActors = await trx
        .selectFrom('capability_decisions')
        .select('actor_id')
        .where('request_id', '=', id)
        .where('kind', 'in', [
          'triage',
          'needs_clarification',
          'accepted',
          'rejected',
          'alternative_proposed',
          'provider_started',
          'provider_review',
          'provider_rework',
          'published',
        ])
        .execute();
      if (
        r.requested_by !== ctx.scope.userId &&
        providerActors.some((d) => d.actor_id === ctx.scope.userId)
      )
        throw new DomainError(
          'forbidden',
          'People who acted for the provider cannot verify the consumer side.',
        );
      const evidence = await trx
        .insertInto('evidence_records')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: r.company_id,
          subject_type: 'capability_request',
          subject_id: id,
          evidence_type: 'consumer_test',
          origin: input.evidence.origin,
          artifact_uri: input.evidence.artifactUri,
          content_sha256: input.evidence.contentSha256,
          summary: JSON.stringify({ result: input.result, ...input.evidence.summary }),
          verifier_id: ctx.scope.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      let current = r;
      if (r.state === 'published') {
        await this.move(
          trx,
          ctx,
          r,
          'consumer_integration',
          'consumer_integration',
          'consumer integration under verification',
          {},
          evidence.id,
        );
        current = await trx
          .selectFrom('capability_requests')
          .selectAll()
          .where('id', '=', id)
          .executeTakeFirstOrThrow();
      }
      if (input.result === 'passed')
        await this.move(
          trx,
          ctx,
          current,
          'verified_closed',
          'verified_closed',
          input.reason,
          {},
          evidence.id,
        );
      else
        await this.move(
          trx,
          ctx,
          current,
          'published',
          'consumer_failed',
          input.reason,
          {},
          evidence.id,
        );
      return this.load(trx, id);
    });
  }

  /** Escalation (CAP-011): recorded with history; never an automatic override. */
  async escalate(ctx: Ctx, id: string, reason: string) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const r = await trx
        .selectFrom('capability_requests')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!r) throw notFound();
      if (r.state === 'verified_closed' || r.state === 'cancelled')
        throw new DomainError('conflict', 'A closed request cannot be escalated.');
      await trx
        .updateTable('capability_requests')
        .set({ escalated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await trx
        .insertInto('capability_decisions')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: r.company_id,
          request_id: id,
          kind: 'escalated',
          actor_id: ctx.scope.userId,
          reason,
          from_state: r.state,
          to_state: r.state,
          evidence_id: null,
        })
        .execute();
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'capability_request.escalated',
        resourceType: 'capability_request',
        resourceId: id,
        metadata: { state: r.state, reason },
        event: { type: 'CapabilityEscalated', version: 1, payload: { requestId: id } },
      });
      return this.load(trx, id);
    });
  }

  /** A provider contract changed after delivery: consumer checks against the old one no longer count. */
  async invalidateForNewVersion(
    trx: Trx,
    ctx: Omit<Ctx, 'role'>,
    interfaceId: string,
    newVersionId: string,
  ) {
    const affected = await trx
      .selectFrom('capability_requests as c')
      .innerJoin('interface_versions as v', 'v.id', 'c.delivered_version_id')
      .select(['c.id'])
      .where('v.interface_id', '=', interfaceId)
      .where('c.state', '=', 'consumer_integration')
      .execute();
    for (const a of affected) {
      const r = await trx
        .selectFrom('capability_requests')
        .selectAll()
        .where('id', '=', a.id)
        .executeTakeFirstOrThrow();
      await this.move(
        trx,
        { ...ctx, role: 'admin' },
        r,
        'published',
        'contract_changed',
        `a new contract version (${newVersionId}) was published; consumer verification must be repeated`,
      );
    }
  }
}
