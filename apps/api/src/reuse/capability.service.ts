import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  CapabilityAction,
  CapabilityConsolidate,
  CapabilityQuestion,
  CapabilityQuestionAssign,
  CapabilityQueue,
  CapabilityRequest,
  CapabilityRequestCreate,
  CapabilitySchedule,
  ConsumerVerification,
  PossibleDuplicate,
  ProviderDelivery,
} from '@aicos/contracts';
import { DomainError, type Role } from '@aicos/domain';
import {
  cannotAnswer,
  isUniqueViolation,
  openQuestion,
  questionStranded,
  withTenantTx,
  type OpenQuestion,
  type CapabilityRequestsTable,
  type CapabilityState,
  type DB as Schema,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { designAcceptanceBlock } from '../design/impl-review.service.js';
import { recordChange } from '../audit/record.js';
import { firstOpenDependency } from '../common/dependencies.js';
import { recordAcceptanceReceipt } from '../common/acceptance-receipts.js';
import { RuntimeService, type AuthorizedStart } from '../runtime/runtime.service.js';
import { mayAnswer } from '../operations/capability-questions.js';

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
const changedConcurrently = () =>
  new DomainError('precondition_failed', 'The request changed concurrently. Reload and retry.');
/** A primary in one of these states no longer drives its consolidated requests (ADR-0039). */
const RELEASING_STATES: CapabilityState[] = ['cancelled', 'expired', 'rejected'];

/** Requests that no longer take provider work or comparisons. */
export const CLOSED_CAPABILITY_STATES: CapabilityState[] = [
  'rejected',
  'cancelled',
  'expired',
  'verified_closed',
];
/** States in which the provider still owes a decision or delivery (the provider queue). */
export const PROVIDER_OPEN_STATES: CapabilityState[] = [
  'submitted',
  'triage',
  'needs_clarification',
  'accepted',
  'provider_in_progress',
  'provider_review',
];
/**
 * Decisions only the provider side records (CAP-010): whoever recorded one on a request is a
 * provider decision-maker there and is never handed its question to answer (ADR-0125).
 */
const PROVIDER_DECISION_KINDS = [
  'triage',
  'accepted',
  'rejected',
  'needs_clarification',
  'alternative_proposed',
  'provider_started',
  'provider_review',
  'provider_rework',
  'published',
  'scheduled',
  'consolidated',
];
/** pg_trgm similarity (title + outcome) at or above which an open request is a possible duplicate. */
export const DUPLICATE_SIMILARITY = 0.45;
/** The provider path a consolidated request follows behind its primary. */
const FORWARD: CapabilityState[] = [
  'submitted',
  'triage',
  'accepted',
  'provider_in_progress',
  'provider_review',
  'published',
];
const STEP_KIND: Partial<Record<CapabilityState, string>> = {
  triage: 'triage',
  accepted: 'accepted',
  provider_in_progress: 'provider_started',
  provider_review: 'provider_review',
  published: 'published',
};
/** Where the primary moved to and what consolidated requests take with them. */
interface Follow {
  to: CapabilityState;
  /** The primary request these steps come from. */
  primaryId: string;
  reason: string;
  primaryTitle: string;
  providerTaskId?: string | null;
  deliveredVersionId?: string;
  evidenceId?: string | null;
  /** Runs that run intents started when this delivery released their tasks (ADR-0061 §2). */
  started?: AuthorizedStart[];
  rejectKind?: 'rejected' | 'alternative_proposed';
  alternativeVersionId?: string;
}

/**
 * Consumer-driven, provider-owned capability enhancement (PRD §10B, SAD §13.2A, ADR-015).
 * Team B states the outcome; Team A (the provider application's owning project) decides and
 * delivers; Team B's work stays blocked until a verified provider delivery; only Team B's
 * passing verification closes the request. Nobody approves their own side of the exchange.
 */
@Injectable()
export class CapabilityService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(RuntimeService) private readonly runtime: RuntimeService,
  ) {}

  /** The request row (`date` columns arrive as ISO strings, see createDb). */
  private row(trx: Trx, id: string, lock = false) {
    const q = trx.selectFrom('capability_requests').selectAll().where('id', '=', id);
    return (lock ? q.forUpdate() : q).executeTakeFirst();
  }

  /**
   * Open requests to the same provider application whose title + outcome are similar (CAP-012).
   * Trigram similarity (pg_trgm) of the concatenated text; a hint for the provider, never a merge.
   */
  private async duplicates(
    trx: Trx,
    r: Pick<
      Selectable<CapabilityRequestsTable>,
      'id' | 'provider_application_id' | 'title' | 'requested_outcome'
    >,
  ): Promise<In<typeof PossibleDuplicate>[]> {
    const text = `${r.title} ${r.requested_outcome}`;
    const sim = sql<number>`extensions.similarity(c.title || ' ' || c.requested_outcome, ${text})`;
    const rows = await trx
      .selectFrom('capability_requests as c')
      .select([
        'c.id',
        'c.title',
        'c.state',
        'c.requester_project_id',
        'c.consumer_application_id',
        sim.as('similarity'),
      ])
      .where('c.provider_application_id', '=', r.provider_application_id)
      .where('c.id', '<>', r.id)
      .where('c.state', 'not in', CLOSED_CAPABILITY_STATES)
      .where(sim, '>=', DUPLICATE_SIMILARITY)
      .orderBy('similarity', 'desc')
      .orderBy('c.created_at')
      .limit(10)
      .execute();
    return rows.map((d) => ({
      id: d.id,
      title: d.title,
      state: d.state,
      requesterProjectId: d.requester_project_id,
      consumerApplicationId: d.consumer_application_id,
      similarity: Math.round(Number(d.similarity) * 1000) / 1000,
    }));
  }

  private async load(
    trx: Trx,
    id: string,
    withDuplicates = false,
  ): Promise<In<typeof CapabilityRequest>> {
    const r = await this.row(trx, id);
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
    const consolidated = await trx
      .selectFrom('capability_requests')
      .select('id')
      .where('consolidated_into_id', '=', id)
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
      providerPriority: r.provider_priority,
      scheduledFor: r.scheduled_for,
      capacityNote: r.capacity_note,
      consolidatedIntoId: r.consolidated_into_id,
      consolidatedRequestIds: consolidated.map((c) => c.id),
      ...(withDuplicates ? { possibleDuplicates: await this.duplicates(trx, r) } : {}),
      decisions: decisions.map((d) => ({
        id: d.id,
        kind: d.kind,
        actorId: d.actor_id,
        reason: d.reason,
        fromState: d.from_state,
        toState: d.to_state,
        evidenceId: d.evidence_id,
        providerPriority: d.provider_priority,
        scheduledFor: d.scheduled_for,
        capacityNote: d.capacity_note,
        relatedRequestId: d.related_request_id,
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
      .executeTakeFirst()
      .then((u) => {
        if (Number(u.numUpdatedRows) !== 1) throw changedConcurrently();
      });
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
    // ADR-0073: a workflow acceptance gets a receipt that says so (the task as accepted). The
    // row is locked (the delivery already holds the lock since it checked the reviewer, ADR-0080)
    // and moved only at that version, so the receipt names exactly the version that was moved.
    const before =
      to === 'accepted'
        ? await trx
            .selectFrom('tasks')
            .selectAll()
            .where('id', '=', taskId)
            .forUpdate()
            .executeTakeFirst()
        : undefined;
    let q = trx
      .updateTable('tasks')
      .set({ state: to as never })
      .where('id', '=', taskId)
      .where('state', '=', from as never);
    if (before) q = q.where('version', '=', before.version);
    const r = await q.executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) return;
    const tr = await trx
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
      .returning('id')
      .executeTakeFirstOrThrow();
    if (before)
      await recordAcceptanceReceipt(trx, ctx.scope, before, tr.id, {
        source: 'capability_delivery',
        reviewBasis: null,
        reason,
        reviewedRunId: null,
        evidenceBasis: 'not_stated',
      });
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
      return this.load(trx, r.id, true);
    };
    return outer ? run(outer) : withTenantTx(this.db, ctx.scope, run);
  }

  async get(scope: TenantScope, id: string) {
    return withTenantTx(this.db, scope, (trx) => this.load(trx, id, true));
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

  // -------------------------------------------------------------------- provider question handoff (ADR-0125)
  /** Whether `userId` was ever handed a provider question on this request. */
  private async heldQuestion(trx: Trx, requestId: string, userId: string) {
    return !!(await trx
      .selectFrom('capability_question_assignments')
      .select('id')
      .where('request_id', '=', requestId)
      .where('assignee_id', '=', userId)
      .executeTakeFirst());
  }

  /** Everyone who recorded a provider-side decision on the request (CAP-010). */
  private async providerDeciders(trx: Trx, requestId: string) {
    const rows = await trx
      .selectFrom('capability_decisions')
      .select('actor_id')
      .distinct()
      .where('request_id', '=', requestId)
      .where('kind', 'in', PROVIDER_DECISION_KINDS)
      .execute();
    return new Set(rows.map((x) => x.actor_id));
  }

  private async questionView(
    trx: Trx,
    ctx: Ctx,
    q: OpenQuestion,
  ): Promise<In<typeof CapabilityQuestion>> {
    const members = (
      await sql<{ user_id: string; display_name: string; role: string; state: string }>`
        SELECT user_id, display_name, role, state FROM auth.tenant_members()`.execute(trx)
    ).rows;
    const byId = new Map(members.map((m) => [m.user_id, m]));
    const person = (userId: string) => ({
      userId,
      displayName: byId.get(userId)?.display_name ?? 'Former member',
    });
    const stranded = await questionStranded(trx, q, mayAnswer);
    const assignments = await trx
      .selectFrom('capability_question_assignments')
      .selectAll()
      .where('decision_id', '=', q.decisionId)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    const me = ctx.scope.userId;
    const holds = q.assigneeId === me && mayAnswer(ctx.role);
    const mayRecover = ctx.role === 'owner' && stranded !== null && q.assigneeId !== me;
    const deciders = holds || mayRecover ? await this.providerDeciders(trx, q.requestId) : null;
    return {
      requestId: q.requestId,
      requestVersion: q.requestVersion,
      decisionId: q.decisionId,
      text: q.text,
      askedBy: person(q.askedBy),
      askedAt: q.askedAt.toISOString(),
      requestedBy: person(q.requestedBy),
      assignee: person(q.assigneeId),
      stranded,
      assignments: assignments.map((a) => ({
        id: a.id,
        kind: a.kind,
        assignee: person(a.assignee_id),
        from: person(a.previous_assignee_id),
        assignedBy: person(a.assigned_by),
        reason: a.reason,
        requestVersion: a.request_version,
        assignedAt: a.created_at.toISOString(),
      })),
      you: { mayAnswer: holds && stranded === null, mayHandOff: holds, mayRecover },
      eligibleAssignees: deciders
        ? members
            .filter(
              (m) =>
                cannotAnswer(m, mayAnswer) === null &&
                m.user_id !== q.assigneeId &&
                !deciders.has(m.user_id),
            )
            .map((m) => person(m.user_id))
        : [],
    };
  }

  /** The request's open provider question and who answers it (ADR-0125). */
  async question(ctx: Ctx, id: string) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      if (!(await this.row(trx, id))) throw notFound();
      const q = await openQuestion(trx, id);
      if (!q)
        throw new DomainError('not_found', 'This request is not waiting on a provider question.');
      return this.questionView(trx, ctx, q);
    });
  }

  /**
   * Hands the open provider question to an eligible teammate (ADR-0125), bound to the question
   * (`decisionId`) and the request version (If-Match). Its holder hands it on; an owner recovers
   * it when the holder can no longer answer (suspended, gone, or a role that cannot write the
   * catalog). The recipient must be an active member who may write the catalog, not its holder,
   * and never someone who made a provider decision on the request (CAP-010). The requester stays
   * the requester. The request's version advances, so an answer, a cancellation or another
   * handoff read at the old version is refused (412).
   */
  async assignQuestion(
    ctx: Ctx,
    id: string,
    expected: number,
    input: In<typeof CapabilityQuestionAssign>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const r = await trx
        .selectFrom('capability_requests')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!r) throw notFound();
      if (r.version !== expected)
        throw new DomainError('precondition_failed', 'The request changed since you loaded it.', {
          etag: `"${r.version}"`,
        });
      const q = await openQuestion(trx, id);
      if (!q)
        throw new DomainError('conflict', 'This request is not waiting on a provider question.');
      if (q.decisionId !== input.decisionId)
        throw new DomainError(
          'question_not_current',
          'That is not the request’s open question. Reload to see the current one.',
          { decisionId: q.decisionId },
        );
      const me = ctx.scope.userId;
      const stranded = await questionStranded(trx, q, mayAnswer);
      let kind: 'handoff' | 'recovery';
      if (q.assigneeId === me && mayAnswer(ctx.role)) kind = 'handoff';
      else if (ctx.role === 'owner' && stranded !== null) kind = 'recovery';
      else
        throw new DomainError(
          'forbidden',
          'Only the person who holds the question hands it off; an owner may recover it when they can no longer answer.',
        );
      const ineligible = (detail: string) =>
        new DomainError('question_assignee_ineligible', detail, {
          errors: [{ path: 'assigneeId', message: detail }],
        });
      if (input.assigneeId === q.assigneeId)
        throw ineligible('That teammate already holds this question.');
      const m = await trx
        .selectFrom('memberships')
        .select(['role', 'state'])
        .where('user_id', '=', input.assigneeId)
        .executeTakeFirst();
      if (cannotAnswer(m, mayAnswer) !== null)
        throw ineligible(
          'The question can only be handed to an active member of this organization who may write the catalog.',
        );
      if ((await this.providerDeciders(trx, id)).has(input.assigneeId))
        throw ineligible(
          'That teammate made a provider decision on this request, so they cannot answer for the requesting side (CAP-010).',
        );
      try {
        const a = await trx
          .insertInto('capability_question_assignments')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: r.company_id,
            request_id: r.id,
            decision_id: q.decisionId,
            request_version: r.version,
            assignee_id: input.assigneeId,
            previous_assignee_id: q.assigneeId,
            assigned_by: me,
            kind,
            reason: input.reason,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        // The request's version advances: anything read before the handoff is refused.
        const u = await trx
          .updateTable('capability_requests')
          .set({ state: r.state })
          .where('id', '=', r.id)
          .where('version', '=', r.version)
          .executeTakeFirst();
        if (Number(u.numUpdatedRows) !== 1) throw changedConcurrently();
        await recordChange(trx, {
          tenantId: ctx.scope.tenantId,
          actorId: me,
          correlationId: ctx.correlationId,
          action: 'capability_request.question_assigned',
          resourceType: 'capability_request',
          resourceId: r.id,
          metadata: {
            decisionId: q.decisionId,
            assignmentId: a.id,
            kind,
            from: q.assigneeId,
            to: input.assigneeId,
            requestVersion: r.version,
            reason: input.reason,
          },
          // No question text: the planner reads the records.
          event: {
            type: 'CapabilityQuestionAssigned',
            version: 1,
            payload: { requestId: r.id, decisionId: q.decisionId, assignmentId: a.id, kind },
          },
        });
      } catch (e) {
        if (isUniqueViolation(e)) throw changedConcurrently();
        if (e instanceof Error && 'code' in e && (e as { code?: string }).code === '23514')
          throw new DomainError(
            'question_not_current',
            'That is not the request’s open question. Reload to see the current one.',
          );
        throw e;
      }
      const now = await openQuestion(trx, id);
      if (!now) throw changedConcurrently();
      return this.questionView(trx, ctx, now);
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
        // ADR-0125: a teammate handed this request's question answered for the consumer side.
        if (await this.heldQuestion(trx, r.id, ctx.scope.userId))
          throw new DomainError(
            'forbidden',
            'Someone who was handed this request’s provider question cannot make the provider’s decisions (CAP-010).',
          );
      } else if (input.action === 'clarified') {
        // ADR-0125: only the person holding the open question answers it (the requester, or the
        // teammate it was handed to), by the same calculation as My Work and the push sender.
        const q = await openQuestion(trx, r.id);
        if ((q?.assigneeId ?? r.requested_by) !== ctx.scope.userId || !mayAnswer(ctx.role))
          throw new DomainError(
            'forbidden',
            r.requested_by === ctx.scope.userId
              ? 'This question was handed to a teammate; only they can answer it now.'
              : 'Only the person the provider question is assigned to can answer it.',
          );
      }
      if (providerSide) await this.assertNotFollowing(trx, r);
      let follow: Omit<Follow, 'reason' | 'primaryTitle' | 'primaryId'> | null = null;
      const go = (
        to: CapabilityState,
        kind: string,
        extra: Partial<Selectable<CapabilityRequestsTable>> = {},
      ) => this.move(trx, ctx, r, to, kind, input.reason, extra);
      try {
        switch (input.action) {
          case 'triage':
            await go('triage', 'triage');
            follow = { to: 'triage' };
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
            follow = { to: 'rejected', rejectKind: 'rejected' };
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
            follow = {
              to: 'rejected',
              rejectKind: 'alternative_proposed',
              alternativeVersionId: v.id,
            };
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
            await this.linkBlocked(trx, ctx, r, t.id);
            await go('accepted', 'accepted', { provider_task_id: t.id });
            follow = { to: 'accepted', providerTaskId: t.id };
            break;
          }
          case 'start':
            await go('provider_in_progress', 'provider_started');
            follow = { to: 'provider_in_progress' };
            break;
          case 'submit_review':
            await go('provider_review', 'provider_review');
            follow = { to: 'provider_review' };
            break;
          case 'rework':
            await go('provider_in_progress', 'provider_rework');
            follow = { to: 'provider_in_progress' };
            break;
          case 'cancel':
            if (r.requested_by !== ctx.scope.userId && !isManager(ctx.role))
              throw new DomainError('forbidden', 'Only the requester or a manager can cancel.');
            await go('cancelled', 'cancelled');
            break;
        }
        // Requests consolidated into this one move with it (one provider task, one delivery).
        if (follow)
          await this.propagate(trx, ctx, r, {
            ...follow,
            reason: input.reason,
            primaryTitle: r.title,
          });
        // A cancelled or rejected primary releases whatever could not follow it.
        if (
          input.action === 'cancel' ||
          input.action === 'reject' ||
          input.action === 'alternative'
        )
          await this.releaseFollowers(trx, ctx, r, input.reason);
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
    const started: AuthorizedStart[] = [];
    const result = await withTenantTx(this.db, ctx.scope, async (trx) => {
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
      await this.assertNotFollowing(trx, r);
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
        // Locked from the reviewer check through the move and its receipt (ADR-0080): a
        // concurrent criteria edit or reviewer change lands before (and is seen here) or after.
        const pt = await trx
          .selectFrom('tasks')
          .select(['state', 'reviewer_user_id'])
          .where('id', '=', r.provider_task_id)
          .forUpdate()
          .executeTakeFirst();
        // A named reviewer accepts the provider task themselves (WORK-002); nobody accepts for them.
        // Otherwise the delivery is the decision (CAP-007: an owner/admin who is not the
        // requester, with provider evidence), so it keeps its own rule (ADR-0061 §1).
        const reviewerOk = !pt?.reviewer_user_id || pt.reviewer_user_id === ctx.scope.userId;
        // DES-006: an implementation awaiting design re-review (or with a rejected deviation)
        // keeps the provider task in review; the publish itself stands, with the hold on record.
        const designHold =
          pt?.state === 'in_review' && reviewerOk
            ? await designAcceptanceBlock(trx, r.provider_task_id)
            : null;
        if (designHold)
          await this.holdProviderTask(
            trx,
            ctx,
            { ...r, state: 'published' },
            `Provider task left in review: ${designHold}. Accept it after the design re-review.`,
          );
        else if (pt?.state === 'in_review' && reviewerOk)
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
      await this.releaseBlocked(
        trx,
        ctx,
        r,
        `provider published ${r.title}; integrate and verify`,
        started,
      );
      await this.propagate(trx, ctx, r, {
        to: 'published',
        reason: input.reason,
        primaryTitle: r.title,
        deliveredVersionId: v.id,
        evidenceId: ev[0]?.id ?? null,
        started,
      });
      // Other dependents of the provider task: their intents start the work if nothing else
      // holds it now (the provider task was accepted, or the delivery released them).
      if (r.provider_task_id) {
        const waiting = await trx
          .selectFrom('task_dependencies as d')
          .innerJoin('task_run_intents as i', (j) =>
            j.onRef('i.task_id', '=', 'd.task_id').on('i.state', '=', 'active'),
          )
          .select('d.task_id')
          .where('d.depends_on_task_id', '=', r.provider_task_id)
          .execute();
        started.push(
          ...(
            await this.runtime.startAuthorizedWork(
              trx,
              ctx,
              waiting.map((w) => w.task_id),
              { capabilityRequestId: id },
            )
          ).starts,
        );
      }
      return this.load(trx, id);
    });
    // The delivery and the release committed; a dispatch failure fails only the intent.
    await this.runtime.settleAuthorizedStarts(ctx, started);
    return result;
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
          'scheduled',
          'consolidated',
          'consolidation_released',
          'delivery_not_applicable',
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

  // -------------------------------------------------------------------- consolidation (CAP-012)
  /** The consumer's blocked tasks wait for the provider task (CAP-005). */
  private async linkBlocked(
    trx: Trx,
    ctx: Ctx,
    r: Pick<Selectable<CapabilityRequestsTable>, 'id' | 'company_id' | 'title'>,
    providerTaskId: string,
  ) {
    for (const l of await trx
      .selectFrom('capability_request_links')
      .select('blocked_task_id')
      .where('request_id', '=', r.id)
      .execute())
      await trx
        .insertInto('task_dependencies')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: r.company_id,
          task_id: l.blocked_task_id,
          depends_on_task_id: providerTaskId,
          reason: `capability request "${r.title}"`,
        })
        .onConflict((oc) => oc.doNothing())
        .execute();
  }

  /**
   * Releases this request's own blocked tasks after a published delivery. A blocked task that
   * still waits on another open dependency (ORG-003: anything but accepted or cancelled work,
   * other than this request's provider task) stays blocked; a `consumer_task_held` decision
   * records which dependency holds it.
   */
  private async releaseBlocked(
    trx: Trx,
    ctx: Ctx,
    r: Pick<Selectable<CapabilityRequestsTable>, 'id' | 'company_id'>,
    reason: string,
    started: AuthorizedStart[] | undefined,
  ) {
    const req = await trx
      .selectFrom('capability_requests')
      .select(['provider_task_id', 'state'])
      .where('id', '=', r.id)
      .executeTakeFirstOrThrow();
    for (const l of await trx
      .selectFrom('capability_request_links')
      .select('blocked_task_id')
      .where('request_id', '=', r.id)
      .orderBy('blocked_task_id')
      .execute()) {
      // The shared effective-dependency rule (ADR-0061): this delivered request's provider task,
      // and any other delivered request's, no longer holds the task.
      const open = await firstOpenDependency(trx, l.blocked_task_id);
      if (open) {
        const moved = await trx
          .selectFrom('tasks')
          .select('state')
          .where('id', '=', l.blocked_task_id)
          .executeTakeFirst();
        // Only a task this delivery would have released is held; anything else is left alone.
        if (moved?.state === 'blocked')
          await this.holdConsumerTask(trx, ctx, { ...r, state: req.state }, l.blocked_task_id, {
            id: open.id,
            title: open.title,
            state: open.state,
          });
        continue;
      }
      // A run authorized in advance starts now (checked against the task as it was authorized,
      // before anything moves it); otherwise, or when the intent fails, the task is released.
      // Only a caller that dispatches the started runs after commit passes `started`.
      if (started) {
        const authorized = await this.runtime.startAuthorizedWork(trx, ctx, [l.blocked_task_id], {
          capabilityRequestId: r.id,
        });
        if (authorized.starts.length) {
          started.push(...authorized.starts);
          continue;
        }
      }
      await this.setTask(trx, ctx, l.blocked_task_id, r.company_id, 'blocked', 'ready', reason);
    }
  }

  /** Records that a consumer task stays blocked after a delivery: another dependency is open. */
  private async holdConsumerTask(
    trx: Trx,
    ctx: Ctx,
    r: Pick<Selectable<CapabilityRequestsTable>, 'id' | 'company_id' | 'state'>,
    taskId: string,
    open: { id: string; title: string; state: string },
  ) {
    const reason = `Task ${taskId} stays blocked: it also depends on "${open.title}" (${open.id}), which is ${open.state} and not accepted yet.`;
    await trx
      .insertInto('capability_decisions')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: r.company_id,
        request_id: r.id,
        kind: 'consumer_task_held',
        actor_id: ctx.scope.userId,
        reason: reason.slice(0, 2000),
        from_state: r.state,
        to_state: r.state,
        evidence_id: null,
      })
      .execute();
    await recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action: 'capability_request.consumer_task_held',
      resourceType: 'capability_request',
      resourceId: r.id,
      metadata: { taskId, blockingTaskId: open.id, reason },
      event: {
        type: 'CapabilityRequestChanged',
        version: 1,
        payload: { requestId: r.id, kind: 'consumer_task_held', taskId },
      },
    });
  }

  /**
   * A request consolidated into a primary that is still open is driven by the primary: the
   * provider acts there, once, for every consolidated request.
   */
  private async following(
    trx: Trx,
    r: Pick<Selectable<CapabilityRequestsTable>, 'consolidated_into_id'>,
  ) {
    if (!r.consolidated_into_id) return null;
    const p = await trx
      .selectFrom('capability_requests')
      .select(['id', 'title', 'state'])
      .where('id', '=', r.consolidated_into_id)
      .executeTakeFirst();
    return p && !RELEASING_STATES.includes(p.state) ? p : null;
  }

  private async assertNotFollowing(trx: Trx, r: Selectable<CapabilityRequestsTable>) {
    const p = await this.following(trx, r);
    if (p)
      throw new DomainError(
        'conflict',
        `This request is consolidated into "${p.title}" (${p.id}); the provider acts on that request.`,
      );
  }

  /** Records that the provider task was not accepted on delivery because of the design gate. */
  private async holdProviderTask(
    trx: Trx,
    ctx: Ctx,
    r: Pick<
      Selectable<CapabilityRequestsTable>,
      'id' | 'company_id' | 'state' | 'provider_task_id'
    >,
    reason: string,
  ) {
    await trx
      .insertInto('capability_decisions')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: r.company_id,
        request_id: r.id,
        kind: 'provider_task_held',
        actor_id: ctx.scope.userId,
        reason: reason.slice(0, 2000),
        from_state: r.state,
        to_state: r.state,
        evidence_id: null,
      })
      .execute();
    await recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action: 'capability_request.provider_task_held',
      resourceType: 'capability_request',
      resourceId: r.id,
      metadata: { providerTaskId: r.provider_task_id, reason },
      event: {
        type: 'CapabilityRequestChanged',
        version: 1,
        payload: { requestId: r.id, kind: 'provider_task_held', taskId: r.provider_task_id },
      },
    });
  }

  /** Appends a decision that changes no state (from = to). */
  private async note(
    trx: Trx,
    ctx: Ctx,
    r: Pick<Selectable<CapabilityRequestsTable>, 'id' | 'company_id' | 'state'>,
    kind: 'consolidation_released' | 'delivery_not_applicable',
    reason: string,
    relatedId: string,
  ) {
    await trx
      .insertInto('capability_decisions')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: r.company_id,
        request_id: r.id,
        kind,
        actor_id: ctx.scope.userId,
        reason: reason.slice(0, 2000),
        from_state: r.state,
        to_state: r.state,
        evidence_id: null,
        related_request_id: relatedId,
      })
      .execute();
    await recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action: `capability_request.${kind}`,
      resourceType: 'capability_request',
      resourceId: r.id,
      metadata: { primaryRequestId: relatedId, reason },
      event: {
        type: 'CapabilityRequestChanged',
        version: 1,
        payload: { requestId: r.id, kind, primaryRequestId: relatedId },
      },
    });
  }

  /**
   * The primary was cancelled, expired or rejected: every consolidated request still open is
   * driven on its own again (queue, scheduling, provider actions), with the release on record.
   */
  private async releaseFollowers(
    trx: Trx,
    ctx: Ctx,
    primary: Pick<Selectable<CapabilityRequestsTable>, 'id' | 'title'>,
    reason: string,
  ) {
    const now = await this.row(trx, primary.id);
    if (!now || !RELEASING_STATES.includes(now.state)) return;
    const children = await trx
      .selectFrom('capability_requests')
      .selectAll()
      .where('consolidated_into_id', '=', primary.id)
      .where('state', 'not in', CLOSED_CAPABILITY_STATES)
      .execute();
    for (const c of children)
      await this.note(
        trx,
        ctx,
        c,
        'consolidation_released',
        `The primary request "${primary.title}" is ${now.state}; this request is handled on its own again. ${reason}`,
        primary.id,
      );
  }

  private async propagate(
    trx: Trx,
    ctx: Ctx,
    primary: Pick<Selectable<CapabilityRequestsTable>, 'id'>,
    f: Omit<Follow, 'primaryId'>,
  ) {
    const children = await trx
      .selectFrom('capability_requests')
      .select('id')
      .where('consolidated_into_id', '=', primary.id)
      .orderBy('created_at')
      .execute();
    for (const c of children) await this.follow(trx, ctx, c.id, { ...f, primaryId: primary.id });
  }

  /**
   * Walks a consolidated request along the provider path to where its primary is, one legal
   * transition at a time, each recorded on the request itself. It keeps its own blocked tasks,
   * consumer verification and grants; it only shares the provider task and the delivery.
   */
  private async follow(trx: Trx, ctx: Ctx, childId: string, f: Follow) {
    const reason = `${f.reason} (via consolidated request "${f.primaryTitle}")`.slice(0, 2000);
    const rank = (s: CapabilityState) => (s === 'needs_clarification' ? 0.5 : FORWARD.indexOf(s));
    for (let step = 0; step < FORWARD.length + 2; step++) {
      const c = await this.row(trx, childId);
      if (!c || CLOSED_CAPABILITY_STATES.includes(c.state) || c.state === f.to) return;
      let next: CapabilityState;
      let kind: string;
      const extra: Partial<Selectable<CapabilityRequestsTable>> = {};
      if (f.to === 'rejected') {
        if (c.state === 'triage') {
          next = 'rejected';
          kind = f.rejectKind ?? 'rejected';
          if (f.alternativeVersionId) extra.alternative_version_id = f.alternativeVersionId;
        } else if (c.state === 'submitted' || c.state === 'needs_clarification') {
          next = 'triage';
          kind = 'triage';
        } else return; // past triage: a rejection no longer applies to it
      } else if (f.to === 'provider_in_progress' && c.state === 'provider_review') {
        next = 'provider_in_progress';
        kind = 'provider_rework';
      } else {
        const at = rank(c.state);
        const to = rank(f.to);
        if (at < 0 || to < 0 || at >= to) return;
        const step = c.state === 'needs_clarification' ? 'triage' : FORWARD[at + 1];
        const stepKind = step && STEP_KIND[step];
        if (!step || !stepKind) return;
        next = step;
        kind = stepKind;
      }
      if (next === 'accepted') {
        if (!f.providerTaskId) return;
        extra.provider_task_id = f.providerTaskId;
        await this.linkBlocked(trx, ctx, c, f.providerTaskId);
      }
      if (next === 'published') {
        if (!f.deliveredVersionId) return;
        // Defense in depth: a delivery counts only where the version is published.
        const v = await trx
          .selectFrom('interface_versions')
          .select(['environments', 'semantic_version'])
          .where('id', '=', f.deliveredVersionId)
          .executeTakeFirst();
        if (!v || !v.environments.includes(c.target_environment)) {
          await this.note(
            trx,
            ctx,
            c,
            'delivery_not_applicable',
            `The shared delivery (${v?.semantic_version ?? 'unknown version'}) is not published for ${c.target_environment}; this request stays unpublished.`,
            f.primaryId,
          );
          return;
        }
        extra.delivered_version_id = f.deliveredVersionId;
      }
      await this.move(
        trx,
        ctx,
        c,
        next,
        kind,
        reason,
        extra,
        next === 'published' ? (f.evidenceId ?? null) : null,
      );
      if (next === 'published')
        await this.releaseBlocked(
          trx,
          ctx,
          c,
          `provider published ${c.title}; integrate and verify`,
          f.started,
        );
    }
  }

  /**
   * Provider-side consolidation of a duplicate into a primary request (CAP-012): an owner/admin
   * who requested neither. The duplicate then shares the primary's provider task and delivery;
   * each request keeps its own blocked tasks, consumer verification and grants.
   */
  async consolidate(
    ctx: Ctx,
    id: string,
    expected: number,
    input: In<typeof CapabilityConsolidate>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      // Lock both rows in id order (no deadlock between opposite consolidations).
      const locked = new Map<string, Selectable<CapabilityRequestsTable>>();
      for (const x of [id, input.intoRequestId].sort()) {
        const row = await this.row(trx, x, true);
        if (row) locked.set(x, row);
      }
      const a = locked.get(id);
      const b = locked.get(input.intoRequestId);
      if (!a || !b || a.company_id !== b.company_id) throw notFound();
      if (a.version !== expected)
        throw new DomainError('precondition_failed', 'The request changed since you loaded it.', {
          etag: `"${a.version}"`,
        });
      if (!isManager(ctx.role))
        throw new DomainError(
          'forbidden',
          'Consolidation is a provider decision made by an owner or admin.',
        );
      if (a.requested_by === ctx.scope.userId || b.requested_by === ctx.scope.userId)
        throw new DomainError(
          'forbidden',
          'A requester of either request cannot consolidate them (CAP-010).',
        );
      if (a.id === b.id)
        throw new DomainError('conflict', 'A request cannot be consolidated into itself.');
      if (a.provider_application_id !== b.provider_application_id)
        throw new DomainError(
          'conflict',
          'Only requests to the same provider application can be consolidated.',
        );
      if (a.consolidated_into_id)
        throw new DomainError('conflict', 'This request is already consolidated.');
      if (b.consolidated_into_id)
        throw new DomainError(
          'conflict',
          'That request is itself consolidated; consolidate into its primary instead.',
        );
      const own = await trx
        .selectFrom('capability_requests')
        .select('id')
        .where('consolidated_into_id', '=', a.id)
        .executeTakeFirst();
      if (own)
        throw new DomainError(
          'conflict',
          'Other requests are consolidated into this one; it stays their primary.',
        );
      if (!['submitted', 'triage', 'needs_clarification'].includes(a.state))
        throw new DomainError(
          'conflict',
          `Only a request the provider has not accepted yet can be consolidated (this one is ${a.state.replace(/_/g, ' ')}).`,
        );
      if (!PROVIDER_OPEN_STATES.includes(b.state))
        throw new DomainError(
          'conflict',
          `The primary request is ${b.state.replace(/_/g, ' ')}; consolidate into a request the provider is still working on.`,
        );
      // One delivery serves both only if both need it in the same environment.
      if (a.target_environment !== b.target_environment)
        throw new DomainError(
          'conflict',
          `This request needs ${a.target_environment} and the primary needs ${b.target_environment}; one delivery cannot serve both.`,
        );
      const u = await trx
        .updateTable('capability_requests')
        .set({ consolidated_into_id: b.id })
        .where('id', '=', a.id)
        .where('version', '=', a.version)
        .executeTakeFirst();
      if (Number(u.numUpdatedRows) !== 1) throw changedConcurrently();
      for (const [self, other] of [
        [a, b],
        [b, a],
      ] as const)
        await trx
          .insertInto('capability_decisions')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: self.company_id,
            request_id: self.id,
            kind: 'consolidated',
            actor_id: ctx.scope.userId,
            reason: input.reason,
            from_state: self.state,
            to_state: self.state,
            evidence_id: null,
            related_request_id: other.id,
          })
          .execute();
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'capability_request.consolidated',
        resourceType: 'capability_request',
        resourceId: a.id,
        metadata: { intoRequestId: b.id, reason: input.reason },
        event: {
          type: 'CapabilityConsolidated',
          version: 1,
          payload: { requestId: a.id, intoRequestId: b.id },
        },
      });
      await this.follow(trx, ctx, a.id, {
        primaryId: b.id,
        to: b.state,
        reason: input.reason,
        primaryTitle: b.title,
        providerTaskId: b.provider_task_id,
      });
      return this.load(trx, a.id, true);
    });
  }

  // -------------------------------------------------------------------- scheduling (CAP-013)
  /** Provider-side priority, date and capacity note; each change is an appended decision. */
  async schedule(ctx: Ctx, id: string, expected: number, input: In<typeof CapabilitySchedule>) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const r = await this.row(trx, id);
      if (!r) throw notFound();
      if (r.version !== expected)
        throw new DomainError('precondition_failed', 'The request changed since you loaded it.', {
          etag: `"${r.version}"`,
        });
      if (!isManager(ctx.role) || r.requested_by === ctx.scope.userId)
        throw new DomainError(
          'forbidden',
          'Scheduling is a provider decision made by an owner or admin who did not request it.',
        );
      if (await this.following(trx, r))
        throw new DomainError(
          'conflict',
          'This request is consolidated; schedule its primary request instead.',
        );
      if (!PROVIDER_OPEN_STATES.includes(r.state))
        throw new DomainError(
          'conflict',
          `Only open provider work can be scheduled (this request is ${r.state.replace(/_/g, ' ')}).`,
        );
      await trx
        .updateTable('capability_requests')
        .set({
          provider_priority: input.providerPriority,
          scheduled_for: input.scheduledFor,
          capacity_note: input.capacityNote,
        })
        .where('id', '=', id)
        .where('version', '=', r.version)
        .executeTakeFirst()
        .then((u) => {
          if (Number(u.numUpdatedRows) !== 1) throw changedConcurrently();
        });
      await trx
        .insertInto('capability_decisions')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: r.company_id,
          request_id: id,
          kind: 'scheduled',
          actor_id: ctx.scope.userId,
          reason: input.reason,
          from_state: r.state,
          to_state: r.state,
          evidence_id: null,
          provider_priority: input.providerPriority,
          scheduled_for: input.scheduledFor,
          capacity_note: input.capacityNote,
        })
        .execute();
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'capability_request.scheduled',
        resourceType: 'capability_request',
        resourceId: id,
        metadata: {
          providerPriority: input.providerPriority,
          scheduledFor: input.scheduledFor,
          capacityNote: input.capacityNote,
          reason: input.reason,
        },
        event: {
          type: 'CapabilityScheduled',
          version: 1,
          payload: {
            requestId: id,
            providerPriority: input.providerPriority,
            scheduledFor: input.scheduledFor,
          },
        },
      });
      return this.load(trx, id, true);
    });
  }

  /**
   * The provider project's queue (CAP-013): open primary requests ordered by provider priority,
   * then scheduled date, then age; impact is the number of distinct consuming applications
   * waiting on the work (consolidated requests included).
   */
  async queue(scope: TenantScope, projectId: string): Promise<In<typeof CapabilityQueue>> {
    return withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('projects')
          .select('id')
          .where('id', '=', projectId)
          .executeTakeFirst())
      )
        throw notFound();
      const rows = await trx
        .selectFrom('capability_requests')
        .selectAll()
        .where('provider_project_id', '=', projectId)
        // Primaries, and consolidated requests whose primary was cancelled, expired or rejected.
        .where((eb) =>
          eb.or([
            eb('consolidated_into_id', 'is', null),
            eb.exists(
              eb
                .selectFrom('capability_requests as p')
                .select('p.id')
                .whereRef('p.id', '=', 'capability_requests.consolidated_into_id')
                .where('p.state', 'in', RELEASING_STATES),
            ),
          ]),
        )
        .where('state', 'in', PROVIDER_OPEN_STATES)
        .orderBy(sql`provider_priority ASC NULLS LAST`)
        .orderBy(sql`scheduled_for ASC NULLS LAST`)
        .orderBy('created_at')
        .orderBy('id')
        .limit(200)
        .execute();
      const ids = rows.map((r) => r.id);
      const children = ids.length
        ? await trx
            .selectFrom('capability_requests')
            .select(['id', 'consolidated_into_id', 'consumer_application_id'])
            .where('consolidated_into_id', 'in', ids)
            .orderBy('created_at')
            .execute()
        : [];
      const all = [...ids, ...children.map((c) => c.id)];
      const blocked = all.length
        ? await trx
            .selectFrom('capability_request_links')
            .select(['request_id', (eb) => eb.fn.countAll<string>().as('n')])
            .where('request_id', 'in', all)
            .groupBy('request_id')
            .execute()
        : [];
      const blockedBy = new Map(blocked.map((b) => [b.request_id, Number(b.n)]));
      const now = Date.now();
      return {
        projectId,
        items: rows.map((r) => {
          const kids = children.filter((c) => c.consolidated_into_id === r.id);
          const consumers = [
            ...new Set([r.consumer_application_id, ...kids.map((k) => k.consumer_application_id)]),
          ];
          return {
            requestId: r.id,
            title: r.title,
            state: r.state,
            requesterPriority: r.priority,
            providerPriority: r.provider_priority,
            scheduledFor: r.scheduled_for,
            capacityNote: r.capacity_note,
            createdAt: r.created_at.toISOString(),
            ageDays: Math.max(0, Math.floor((now - r.created_at.getTime()) / 86_400_000)),
            consumingApplications: consumers.length,
            consumerApplicationIds: consumers,
            consolidatedRequestIds: kids.map((k) => k.id),
            blockedTasks: [r.id, ...kids.map((k) => k.id)].reduce(
              (n, x) => n + (blockedBy.get(x) ?? 0),
              0,
            ),
          };
        }),
      };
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
