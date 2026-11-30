import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type RawBuilder, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  AcceptanceCitation,
  CarryForwardEligibility,
  RequirementCarryForward,
  RequirementCarryForwardCreate,
  TaskFollowUp,
  TaskFollowUpCreate,
  TaskState as TaskStateSchema,
  AcceptanceCitationSummary,
  CriterionCoverage,
  CriterionCoverageSummary,
  RequirementRef,
  Requirement,
  RequirementCreate,
  RequirementLink,
  RequirementLinkCandidatePage,
  RequirementLinkCandidateQuery,
  RequirementLinkCreate,
  RequirementList,
  RequirementSupersede,
  RequirementSupersedeResult,
  RequirementTrace,
  RequirementUpdate,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import {
  isCheckViolation,
  isForeignKeyViolation,
  isUniqueViolation,
  withTenantTx,
  type DB as Schema,
  type RequirementLinksTable,
  type RequirementsTable,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import { traceAcceptances } from '../common/acceptance-receipts.js';
import type { CursorCodec } from '../common/cursor.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
export interface Ctx {
  scope: TenantScope;
  correlationId: string;
}

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const iso = (d: Date) => d.toISOString();
const stale = () =>
  new DomainError(
    'precondition_failed',
    'The requirement changed since you loaded it. Reload and retry.',
  );
/**
 * Allowed status moves through an update; mirrored by the requirement_status_guard trigger.
 * Superseding (draft or agreed → superseded) goes through `supersede` only (ADR-0111).
 */
const MOVES: Record<string, readonly string[]> = {
  draft: ['agreed'],
  agreed: [],
  superseded: [],
};
/** Evidence types that are test results. */
const TEST_EVIDENCE = ['contract_test', 'ci_check', 'consumer_test', 'provider_test'];
/** Tables behind each link subject type; every one carries tenant_id and company_id. */
const SUBJECT_TABLE = {
  task: 'tasks',
  design_brief: 'design_briefs',
  pull_request: 'pull_requests',
  evidence: 'evidence_records',
  interface_version: 'interface_versions',
} as const;

const toRequirement = (r: Selectable<RequirementsTable>): In<typeof Requirement> => ({
  id: r.id,
  projectId: r.project_id,
  companyId: r.company_id,
  key: r.key,
  statement: r.statement,
  rationale: r.rationale,
  status: r.status,
  supersession: r.status === 'superseded' ? (r.supersession ?? 'unspecified') : null,
  supersessionReason: r.supersession_reason,
  replacesId: r.replaces_id,
  createdBy: r.created_by,
  version: r.version,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});
const toLink = (l: Selectable<RequirementLinksTable>): In<typeof RequirementLink> => ({
  id: l.id,
  requirementId: l.requirement_id,
  subjectType: l.subject_type,
  subjectId: l.subject_id,
  createdBy: l.created_by,
  createdAt: iso(l.created_at),
});

/**
 * Evidence recorded on a task or one of its runs: the same rule as the task outcome, so
 * "accepted with evidence" means the same thing everywhere.
 */
const taskEvidence = (task: ReturnType<typeof sql.ref>) =>
  sql`(SELECT count(*) FROM evidence_records e
        WHERE e.subject_id = ${task}
           OR e.subject_id IN (SELECT ar.id FROM agent_runs ar WHERE ar.task_id = ${task}))`;

type Citation = In<typeof AcceptanceCitation>;
type CitationSummary = In<typeof AcceptanceCitationSummary>;

/**
 * ADR-0099: the one derivation of what each linked, accepted task's latest acceptance recorded
 * about evidence, from the acceptance receipt and its immutable citations (never from evidence
 * that merely exists on the task or its runs). Same latest-acceptance order as the receipts.
 */
async function linkedAcceptanceCitations(
  trx: Trx,
  requirementIds: string[],
): Promise<{ requirement_id: string; task_id: string; citation: Citation }[]> {
  if (requirementIds.length === 0) return [];
  const res = await sql<{ requirement_id: string; task_id: string; citation: Citation }>`
    SELECT l.requirement_id, t.id AS task_id,
           CASE WHEN rc.transition_id IS NULL THEN 'historical'
                WHEN rc.source <> 'review' THEN 'workflow'
                WHEN rc.evidence_basis = 'cited' AND EXISTS (
                       SELECT 1 FROM task_transition_evidence te
                        WHERE te.tenant_id = rc.tenant_id AND te.transition_id = rc.transition_id)
                  THEN 'cited'
                WHEN rc.evidence_basis = 'none_cited' THEN 'none_cited'
                ELSE 'not_stated' END AS citation
      FROM requirement_links l
      JOIN tasks t ON t.id = l.subject_id
      LEFT JOIN LATERAL (
        SELECT tt.id FROM task_transitions tt
         WHERE tt.task_id = t.id AND tt.to_state = 'accepted'
         ORDER BY tt.created_at DESC, tt.id DESC LIMIT 1) a ON true
      LEFT JOIN task_acceptance_receipts rc ON rc.transition_id = a.id
     WHERE l.requirement_id = ANY(${requirementIds}::uuid[])
       AND l.subject_type = 'task' AND t.state = 'accepted'`.execute(trx);
  return res.rows;
}

const summarize = (cs: Citation[]): CitationSummary => {
  const n = (c: Citation) => cs.filter((x) => x === c).length;
  return {
    acceptedTasks: cs.length,
    acceptedWithCitedEvidence: n('cited'),
    acceptedNoneCited: n('none_cited'),
    acceptedNotStated: n('not_stated'),
    acceptedByWorkflow: n('workflow'),
    acceptedHistorical: n('historical'),
  };
};

/** `%`, `_` and `\\` are literal in a search term. */
const likeEscape = (q: string) => q.replace(/[\\%_]/g, (c) => `\\${c}`);

type Ref = In<typeof RequirementRef>;
const toRef = (
  r: Pick<Selectable<RequirementsTable>, 'id' | 'key' | 'statement' | 'status'>,
): Ref => ({
  id: r.id,
  key: r.key,
  statement: r.statement,
  status: r.status,
});
const REF_COLUMNS = ['id', 'key', 'statement', 'status', 'replaces_id'] as const;

type Coverage = In<typeof CriterionCoverage>;
/**
 * ADR-0111: what one acceptance's recorded assessments amount to. A criterion counts once
 * however many citations support it, and a citation once for each criterion it supports.
 */
const coverageOf = (
  assessed: readonly { assessment: 'supported' | 'unassessed' }[] | null,
): Coverage => {
  if (!assessed || assessed.length === 0)
    return { state: 'not_recorded', criteria: 0, supported: 0, unassessed: 0 };
  const supported = assessed.filter((a) => a.assessment === 'supported').length;
  const unassessed = assessed.length - supported;
  return {
    state: unassessed === 0 ? 'assessed' : 'unassessed',
    criteria: assessed.length,
    supported,
    unassessed,
  };
};
const coverageSummary = (cs: Coverage[]): In<typeof CriterionCoverageSummary> => ({
  acceptances: cs.length,
  fullyAssessed: cs.filter((c) => c.state === 'assessed').length,
  withUnassessed: cs.filter((c) => c.state === 'unassessed').length,
  notRecorded: cs.filter((c) => c.state === 'not_recorded').length,
  criteriaSupported: cs.reduce((n, c) => n + c.supported, 0),
  criteriaUnassessed: cs.reduce((n, c) => n + c.unassessed, 0),
});

/** Project requirements and their trace to work and evidence (WORK-004). */
@Injectable()
export class RequirementsService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  private audit(
    trx: Trx,
    ctx: Ctx,
    action: string,
    id: string,
    metadata: Record<string, unknown>,
    event: string,
    payload: Record<string, unknown>,
  ) {
    return recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action,
      resourceType: 'requirement',
      resourceId: id,
      metadata,
      event: { type: event, version: 1, payload },
    });
  }

  /**
   * ADR-0126: the person's decision, recorded with the change it makes (same transaction): the
   * requirement as it now is, the version it was at, and for a supersession the reason given.
   */
  private async decide(
    trx: Trx,
    ctx: Ctx,
    r: Selectable<RequirementsTable>,
    kind: 'agreed' | 'replaced' | 'dropped',
    fromVersion: number,
    successorId: string | null,
  ) {
    await trx
      .insertInto('requirement_decisions')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: r.company_id,
        project_id: r.project_id,
        requirement_id: r.id,
        kind,
        from_version: fromVersion,
        to_version: r.version,
        successor_id: successorId,
        reason: kind === 'agreed' ? null : r.supersession_reason,
        actor_id: ctx.scope.userId,
      })
      .execute();
  }

  async create(trx: Trx, ctx: Ctx, projectId: string, input: In<typeof RequirementCreate>) {
    const project = await trx
      .selectFrom('projects')
      .select(['id', 'company_id'])
      .where('id', '=', projectId)
      .executeTakeFirst();
    if (!project) throw notFound();
    const row = await trx
      .insertInto('requirements')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: project.company_id,
        project_id: projectId,
        statement: input.statement,
        rationale: input.rationale,
        created_by: ctx.scope.userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit(
      trx,
      ctx,
      'requirement.created',
      row.id,
      { projectId, key: row.key, statement: row.statement },
      'RequirementCreated',
      { requirementId: row.id, projectId, key: row.key },
    );
    return toRequirement(row);
  }

  // ponytail: requirements per project are few; unpaginated with a hard cap of 500.
  async list(scope: TenantScope, projectId: string): Promise<In<typeof RequirementList>> {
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
        .selectFrom('requirements as r')
        .selectAll('r')
        .select([
          sql<number>`(SELECT count(*) FROM requirement_links l WHERE l.requirement_id = r.id)::int`.as(
            'link_count',
          ),
          sql<boolean>`EXISTS (
            SELECT 1 FROM requirement_links l JOIN tasks t ON t.id = l.subject_id
             WHERE l.requirement_id = r.id AND l.subject_type = 'task' AND t.state = 'accepted'
               AND ${taskEvidence(sql.ref('t.id'))} > 0)`.as('verified'),
        ])
        .where('r.project_id', '=', projectId)
        .orderBy('r.seq')
        .limit(500)
        .execute();
      const citations = await linkedAcceptanceCitations(
        trx,
        rows.map((r) => r.id),
      );
      const successors = rows.length
        ? await trx
            .selectFrom('requirements')
            .select([...REF_COLUMNS])
            .where(
              'replaces_id',
              'in',
              rows.map((r) => r.id),
            )
            .execute()
        : [];
      return {
        items: rows.map((r) => ({
          ...toRequirement(r),
          replacedBy: ((s) => (s ? toRef(s) : null))(
            successors.find((s) => s.replaces_id === r.id),
          ),
          linkCount: r.link_count,
          trace: r.verified ? ('verified' as const) : ('unverified' as const),
          acceptanceCitations: summarize(
            citations.filter((c) => c.requirement_id === r.id).map((c) => c.citation),
          ),
        })),
      };
    });
  }

  async update(ctx: Ctx, id: string, expected: number, input: In<typeof RequirementUpdate>) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const cur = await trx
        .selectFrom('requirements')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!cur) throw notFound();
      if (cur.version !== expected) throw stale();
      if (cur.status === 'superseded')
        throw new DomainError('conflict', `${cur.key} is superseded and can no longer change.`);
      if (input.status === 'superseded')
        throw new DomainError(
          'conflict',
          `Replace or drop ${cur.key} with a reason to supersede it; its status alone cannot change to superseded.`,
        );
      if (input.status !== undefined && input.status !== cur.status)
        if (!MOVES[cur.status]?.includes(input.status))
          throw new DomainError(
            'conflict',
            `A requirement cannot move from ${cur.status} to ${input.status}.`,
          );
      if (
        cur.status === 'agreed' &&
        input.statement !== undefined &&
        input.statement !== cur.statement
      )
        throw new DomainError(
          'conflict',
          `${cur.key} is agreed; replace it with a new requirement to change the statement.`,
        );
      const changes: Partial<{
        statement: string;
        rationale: string;
        status: Selectable<RequirementsTable>['status'];
      }> = {};
      if (input.statement !== undefined) changes.statement = input.statement;
      if (input.rationale !== undefined) changes.rationale = input.rationale;
      if (input.status !== undefined) changes.status = input.status;
      const row = await trx
        .updateTable('requirements')
        .set(changes)
        .where('id', '=', id)
        .where('version', '=', expected)
        .returningAll()
        .executeTakeFirst()
        .catch((e: unknown) => {
          if (isCheckViolation(e))
            throw new DomainError('conflict', 'This change breaks the requirement status rules.');
          throw e;
        });
      if (!row) throw stale();
      if (cur.status === 'draft' && row.status === 'agreed')
        await this.decide(trx, ctx, row, 'agreed', expected, null);
      await this.audit(
        trx,
        ctx,
        'requirement.updated',
        id,
        { changed: Object.keys(changes), ...input, fromVersion: expected, toVersion: row.version },
        'RequirementUpdated',
        { requirementId: id, status: row.status, version: row.version },
      );
      return toRequirement(row);
    });
  }

  /**
   * ADR-0111: supersedes a requirement, with the person's reason, in one version-checked
   * transaction. `replace` creates the successor (a draft of the same project, its own key,
   * linked to this one) before this one is superseded as replaced; `drop` records none. A stale
   * version refuses (and rolls back) both. Links, receipts and plan snapshots keep pointing at
   * this requirement; nothing moves to the successor.
   */
  async supersede(
    trx: Trx,
    ctx: Ctx,
    id: string,
    expected: number,
    input: In<typeof RequirementSupersede>,
  ): Promise<In<typeof RequirementSupersedeResult>> {
    // The row lock orders two supersessions of one requirement: the later one sees the new
    // version (or the superseded status) and is refused.
    const cur = await trx
      .selectFrom('requirements')
      .selectAll()
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!cur) throw notFound();
    if (cur.version !== expected) throw stale();
    if (cur.status === 'superseded')
      throw new DomainError('conflict', `${cur.key} is already superseded.`);
    const refused = (e: unknown) => {
      if (isUniqueViolation(e))
        throw new DomainError('conflict', `${cur.key} already has a successor.`);
      if (isCheckViolation(e))
        throw new DomainError('conflict', 'This change breaks the requirement status rules.');
      throw e;
    };
    let successor: Selectable<RequirementsTable> | null = null;
    if (input.kind === 'replace') {
      successor = await trx
        .insertInto('requirements')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: cur.company_id,
          project_id: cur.project_id,
          statement: input.statement,
          rationale: input.rationale,
          created_by: ctx.scope.userId,
          replaces_id: id,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
        .catch(refused);
      await this.audit(
        trx,
        ctx,
        'requirement.created',
        successor.id,
        {
          projectId: cur.project_id,
          key: successor.key,
          statement: successor.statement,
          replacesId: id,
          replacesKey: cur.key,
        },
        'RequirementCreated',
        { requirementId: successor.id, projectId: cur.project_id, key: successor.key },
      );
    }
    const supersession = input.kind === 'replace' ? ('replaced' as const) : ('dropped' as const);
    const row = await trx
      .updateTable('requirements')
      .set({ status: 'superseded', supersession, supersession_reason: input.reason })
      .where('id', '=', id)
      .where('version', '=', expected)
      .returningAll()
      .executeTakeFirst()
      .catch(refused);
    if (!row) throw stale();
    await this.decide(trx, ctx, row, supersession, expected, successor?.id ?? null);
    await this.audit(
      trx,
      ctx,
      'requirement.superseded',
      id,
      {
        key: row.key,
        supersession,
        reason: input.reason,
        fromStatus: cur.status,
        successorId: successor?.id ?? null,
        successorKey: successor?.key ?? null,
        fromVersion: expected,
        toVersion: row.version,
      },
      'RequirementSuperseded',
      {
        requirementId: id,
        supersession,
        successorId: successor?.id ?? null,
        version: row.version,
      },
    );
    return {
      requirement: toRequirement(row),
      successor: successor ? toRequirement(successor) : null,
    };
  }

  private async open(trx: Trx, id: string) {
    const r = await trx
      .selectFrom('requirements')
      .select(['id', 'company_id', 'project_id', 'key', 'status'])
      .where('id', '=', id)
      .executeTakeFirst();
    if (!r) throw notFound();
    if (r.status === 'superseded')
      throw new DomainError('conflict', `${r.key} is superseded; its trace is closed.`);
    return r;
  }

  /** Links a record in the same company. Anything else is 404, disclosing nothing beyond it. */
  async addLink(trx: Trx, ctx: Ctx, id: string, input: In<typeof RequirementLinkCreate>) {
    const req = await this.open(trx, id);
    const subject = await trx
      .selectFrom(SUBJECT_TABLE[input.subjectType])
      .select('id')
      .where('id', '=', input.subjectId)
      .where('company_id', '=', req.company_id)
      .executeTakeFirst();
    if (!subject)
      throw new DomainError(
        'not_found',
        `The ${input.subjectType.replace('_', ' ')} was not found.`,
      );
    let row;
    try {
      row = await trx
        .insertInto('requirement_links')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: req.company_id,
          requirement_id: id,
          subject_type: input.subjectType,
          subject_id: input.subjectId,
          created_by: ctx.scope.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('conflict', 'This link already exists.');
      if (isForeignKeyViolation(e)) throw notFound();
      throw e;
    }
    await this.audit(
      trx,
      ctx,
      'requirement.link_added',
      id,
      { linkId: row.id, subjectType: row.subject_type, subjectId: row.subject_id },
      'RequirementLinked',
      { requirementId: id, linkId: row.id, subjectType: row.subject_type },
    );
    return toLink(row);
  }

  async removeLink(ctx: Ctx, id: string, linkId: string) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      await this.open(trx, id);
      const gone = await trx
        .deleteFrom('requirement_links')
        .where('id', '=', linkId)
        .where('requirement_id', '=', id)
        .returningAll()
        .executeTakeFirst();
      if (!gone) throw notFound();
      await this.audit(
        trx,
        ctx,
        'requirement.link_removed',
        id,
        { linkId, subjectType: gone.subject_type, subjectId: gone.subject_id },
        'RequirementUnlinked',
        { requirementId: id, linkId },
      );
    });
  }

  /**
   * Everything a requirement is realized or proven by: linked tasks (with state and evidence),
   * design briefs, pull requests (linked, or opened for linked tasks), interface versions, and
   * the evidence recorded on all of them. `verified` needs an accepted task with evidence
   * (ADR-0030); `acceptanceCitations` separately counts what each acceptance cited (ADR-0099).
   */
  async trace(scope: TenantScope, id: string): Promise<In<typeof RequirementTrace>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const req = await trx
        .selectFrom('requirements')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!req) throw notFound();
      // ADR-0111: the requirement this one replaces and the one that replaced it.
      const lineage = await trx
        .selectFrom('requirements')
        .select([...REF_COLUMNS])
        .where((eb) =>
          eb.or([
            eb('replaces_id', '=', id),
            ...(req.replaces_id ? [eb('id', '=', req.replaces_id)] : []),
          ]),
        )
        .execute();
      const predecessor = lineage.find((x) => x.id === req.replaces_id);
      const successor = lineage.find((x) => x.replaces_id === id);
      const links = await trx
        .selectFrom('requirement_links')
        .selectAll()
        .where('requirement_id', '=', id)
        .orderBy('created_at')
        .orderBy('id')
        .execute();
      const of = (type: string) => links.filter((l) => l.subject_type === type);
      const linkFor = (type: string, subject: string) =>
        links.find((l) => l.subject_type === type && l.subject_id === subject)?.id ?? null;
      const ids = (type: string) => of(type).map((l) => l.subject_id);

      const tasks = ids('task').length
        ? await trx
            .selectFrom('tasks as t')
            .select([
              't.id',
              't.project_id',
              't.title',
              't.state',
              sql<number>`${taskEvidence(sql.ref('t.id'))}::int`.as('evidence_count'),
            ])
            .where('t.id', 'in', ids('task'))
            .execute()
        : [];
      const briefs = ids('design_brief').length
        ? await trx
            .selectFrom('design_briefs')
            .select(['id', 'title', 'status'])
            .where('id', 'in', ids('design_brief'))
            .execute()
        : [];
      const versions = ids('interface_version').length
        ? await trx
            .selectFrom('interface_versions')
            .select(['id', 'interface_id', 'semantic_version'])
            .where('id', 'in', ids('interface_version'))
            .execute()
        : [];
      const taskIds = tasks.map((t) => t.id);
      const prs =
        ids('pull_request').length || taskIds.length
          ? await trx
              .selectFrom('pull_requests')
              .select([
                'id',
                'task_id',
                'number',
                'url',
                'state',
                'checks_status',
                'checks_completeness',
              ])
              .where((eb) =>
                eb.or([
                  ...(ids('pull_request').length ? [eb('id', 'in', ids('pull_request'))] : []),
                  ...(taskIds.length ? [eb('task_id', 'in', taskIds)] : []),
                ]),
              )
              .orderBy('created_at')
              .orderBy('id')
              .execute()
          : [];
      const runIds = taskIds.length
        ? (
            await trx
              .selectFrom('agent_runs')
              .select('id')
              .where('task_id', 'in', taskIds)
              .execute()
          ).map((r) => r.id)
        : [];
      const subjects = [...taskIds, ...runIds, ...prs.map((p) => p.id)];
      const direct = ids('evidence');
      const evidence =
        subjects.length || direct.length
          ? await trx
              .selectFrom('evidence_records')
              .select([
                'id',
                'subject_type',
                'subject_id',
                'evidence_type',
                'origin',
                'observed_at',
              ])
              .where((eb) =>
                eb.or([
                  ...(direct.length ? [eb('id', 'in', direct)] : []),
                  ...(subjects.length ? [eb('subject_id', 'in', subjects)] : []),
                ]),
              )
              .orderBy('observed_at')
              .orderBy('id')
              .execute()
          : [];
      const byId = <T extends { id: string }>(rows: T[], order: string[]) =>
        order.flatMap((x) => rows.filter((r) => r.id === x));
      const items = evidence.map((e) => ({
        id: e.id,
        subjectType: e.subject_type,
        subjectId: e.subject_id,
        evidenceType: e.evidence_type,
        origin: e.origin,
        observedAt: iso(e.observed_at),
        linkId: linkFor('evidence', e.id),
      }));
      const verified = tasks.some((t) => t.state === 'accepted' && t.evidence_count > 0);
      // ADR-0073: what each accepted task's reviewer accepted and cited.
      const acceptances = await traceAcceptances(
        trx,
        tasks.filter((t) => t.state === 'accepted').map((t) => t.id),
      );
      const citations = await linkedAcceptanceCitations(trx, [id]);
      const citationOf = new Map(citations.map((c) => [c.task_id, c.citation]));
      const acceptanceOf = (taskId: string) => {
        const a = acceptances.get(taskId);
        return a
          ? {
              ...a,
              citation: citationOf.get(taskId) ?? ('historical' as const),
              criterionCoverage: coverageOf(a.criterionAssessments),
            }
          : null;
      };
      return {
        requirement: toRequirement(req),
        predecessor: predecessor ? toRef(predecessor) : null,
        successor: successor ? toRef(successor) : null,
        status: verified ? 'verified' : 'unverified',
        acceptanceCitations: summarize(citations.map((c) => c.citation)),
        // Every linked accepted task counts; one with no recorded acceptance never assessed.
        criterionCoverage: coverageSummary(
          tasks
            .filter((t) => t.state === 'accepted')
            .map((t) => coverageOf(acceptances.get(t.id)?.criterionAssessments ?? null)),
        ),
        tasks: byId(tasks, ids('task')).map((t) => ({
          linkId: linkFor('task', t.id) as string,
          id: t.id,
          projectId: t.project_id,
          title: t.title,
          state: t.state,
          evidenceCount: t.evidence_count,
          acceptance: acceptanceOf(t.id),
        })),
        designBriefs: byId(briefs, ids('design_brief')).map((b) => ({
          linkId: linkFor('design_brief', b.id) as string,
          id: b.id,
          title: b.title,
          status: b.status,
        })),
        pullRequests: prs.map((p) => ({
          linkId: linkFor('pull_request', p.id),
          id: p.id,
          taskId: p.task_id,
          number: p.number,
          url: p.url,
          state: p.state,
          checksStatus: p.checks_status,
          checksCompleteness: p.checks_completeness,
        })),
        interfaceVersions: byId(versions, ids('interface_version')).map((v) => ({
          linkId: linkFor('interface_version', v.id) as string,
          id: v.id,
          interfaceId: v.interface_id,
          semanticVersion: v.semantic_version,
        })),
        evidence: items,
        tests: items.filter((e) => TEST_EVIDENCE.includes(e.evidenceType)),
      };
    });
  }
  /**
   * Records of one type that this requirement can be linked to, in the requirement's project:
   * its tasks and design briefs, pull requests of its tasks, interface versions of applications
   * the project owns, and evidence recorded on any of those (or on runs of its tasks). Every
   * candidate is in the requirement's company, so each one is also accepted by `addLink`.
   * Newest first, keyset-paginated on (at, id).
   */
  async linkCandidates(
    scope: TenantScope,
    id: string,
    cursors: CursorCodec,
    input: In<typeof RequirementLinkCandidateQuery>,
  ): Promise<In<typeof RequirementLinkCandidatePage>> {
    const q = input.q ?? '';
    const listScope = `link-candidates:${scope.tenantId}:${id}:${input.type}:${q}`;
    const after = input.cursor ? cursors.decode(listScope, input.cursor) : undefined;
    const rows = await withTenantTx(this.db, scope, async (trx) => {
      const req = await this.open(trx, id);
      const p = sql`${req.project_id}::uuid`;
      const c = sql`${req.company_id}::uuid`;
      const rid = sql`${id}::uuid`;
      // Every word must match (any field); a word may also be a PR number or revision prefix.
      const terms = q.split(/\s+/).filter(Boolean).slice(0, 8);
      const every = (
        match: (t: { like: string; prefix: string; num: number | null }) => RawBuilder<unknown>,
      ) =>
        terms.length
          ? sql`AND ${sql.join(
              terms.map(
                (w) =>
                  sql`(${match({
                    like: `%${likeEscape(w)}%`,
                    prefix: `${likeEscape(w.toLowerCase())}%`,
                    num: /^#?[0-9]{1,9}$/.test(w) ? Number(w.replace('#', '')) : null,
                  })})`,
              ),
              sql` AND `,
            )}`
          : sql``;
      /** Tasks linked to this requirement: what the trace inherits pull requests and evidence from. */
      const linkedTasks = sql`(SELECT l.subject_id FROM requirement_links l
                                WHERE l.requirement_id = ${rid} AND l.subject_type = 'task')`;
      const projectTasks = sql`(SELECT t.id FROM tasks t WHERE t.project_id = ${p})`;
      const projectPrs = sql`(SELECT pr.id FROM pull_requests pr WHERE pr.task_id IN ${projectTasks})`;
      const traced = sql`(
        SELECT pr.id FROM pull_requests pr
         WHERE pr.task_id IN ${linkedTasks}
            OR pr.id IN (SELECT l.subject_id FROM requirement_links l
                          WHERE l.requirement_id = ${rid} AND l.subject_type = 'pull_request'))`;
      let source;
      switch (input.type) {
        case 'task':
          source = sql`
            SELECT t.id, t.created_at AS at, t.title, '' AS detail, t.state::text AS status,
                   false AS inherited
              FROM tasks t
             WHERE t.project_id = ${p} AND t.company_id = ${c}
               ${every((t) => sql`t.title ILIKE ${t.like}`)}`;
          break;
        case 'design_brief':
          source = sql`
            SELECT b.id, b.created_at AS at, b.title, '' AS detail, b.status::text AS status,
                   false AS inherited
              FROM design_briefs b
             WHERE b.project_id = ${p} AND b.company_id = ${c}
               ${every((t) => sql`b.title ILIKE ${t.like}`)}`;
          break;
        case 'pull_request':
          source = sql`
            SELECT pr.id, pr.created_at AS at, '#' || pr.number AS title,
                   format('%s at %s, for "%s"', pr.head_branch, left(pr.head_sha, 7), t.title) AS detail,
                   pr.state::text AS status, pr.task_id IN ${linkedTasks} AS inherited
              FROM pull_requests pr JOIN tasks t ON t.id = pr.task_id
             WHERE t.project_id = ${p} AND pr.company_id = ${c}
               ${every(
                 (t) => sql`${t.num !== null ? sql`pr.number = ${t.num} OR` : sql``}
                   t.title ILIKE ${t.like} OR pr.head_branch ILIKE ${t.like}
                   OR lower(pr.head_sha) LIKE ${t.prefix}
                   OR lower(coalesce(pr.merge_commit_sha, '')) LIKE ${t.prefix}`,
               )}`;
          break;
        case 'interface_version':
          source = sql`
            SELECT v.id, v.published_at AS at,
                   format('%s: %s %s', a.name, i.name, v.semantic_version) AS title,
                   format('%s, %s', i.protocol, left(v.contract_digest, 19)) AS detail,
                   v.lifecycle::text AS status, false AS inherited
              FROM interface_versions v
              JOIN interfaces i ON i.id = v.interface_id
              JOIN applications a ON a.id = v.application_id
             WHERE a.owning_project_id = ${p} AND v.company_id = ${c}
               ${every(
                 (
                   t,
                 ) => sql`i.name ILIKE ${t.like} OR i.slug ILIKE ${t.like} OR a.name ILIKE ${t.like}
                   OR v.semantic_version LIKE ${t.prefix}
                   OR lower(v.contract_digest) LIKE ${t.prefix}
                   OR lower(v.contract_digest) LIKE ${`sha256:${t.prefix}`}`,
               )}`;
          break;
        case 'evidence':
          source = sql`
            SELECT e.id, e.observed_at AS at, replace(e.evidence_type, '_', ' ') AS title,
                   format('from %s, on %s', e.origin, replace(e.subject_type, '_', ' ')) AS detail,
                   NULL::text AS status,
                   (e.subject_type = 'task' AND e.subject_id IN ${linkedTasks})
                     OR (e.subject_type = 'run' AND e.subject_id IN
                          (SELECT ar.id FROM agent_runs ar WHERE ar.task_id IN ${linkedTasks}))
                     OR (e.subject_type = 'pull_request' AND e.subject_id IN ${traced}) AS inherited
              FROM evidence_records e
             WHERE e.company_id = ${c}
               AND ((e.subject_type = 'task' AND e.subject_id IN ${projectTasks})
                 OR (e.subject_type = 'run' AND e.subject_id IN
                      (SELECT ar.id FROM agent_runs ar WHERE ar.project_id = ${p}))
                 OR (e.subject_type = 'pull_request' AND e.subject_id IN ${projectPrs})
                 OR (e.subject_type = 'interface_version' AND e.subject_id IN
                      (SELECT v.id FROM interface_versions v
                         JOIN applications a ON a.id = v.application_id
                        WHERE a.owning_project_id = ${p})))
               ${every(
                 (t) => sql`e.evidence_type ILIKE ${t.like} OR e.origin ILIKE ${t.like}
                   OR lower(coalesce(e.content_sha256, '')) LIKE ${t.prefix}`,
               )}`;
          break;
      }
      const older = after
        ? sql`WHERE (s.at, s.id) < (${after.ts}::timestamptz, ${after.id}::uuid)`
        : sql``;
      const res = await sql<{
        id: string;
        at: Date;
        cursor_ts: string;
        title: string;
        detail: string;
        status: string | null;
        inherited: boolean;
        link_id: string | null;
      }>`
        SELECT s.*, s.at::text AS cursor_ts, l.id AS link_id FROM (${source}) s
          LEFT JOIN requirement_links l
            ON l.requirement_id = ${rid} AND l.subject_type = ${input.type} AND l.subject_id = s.id
        ${older}
        ORDER BY s.at DESC, s.id DESC
        LIMIT ${input.limit + 1}`.execute(trx);
      return res.rows;
    });
    const page = rows.slice(0, input.limit);
    const last = page.at(-1);
    return {
      items: page.map((x) => ({
        subjectType: input.type,
        id: x.id,
        title: x.title,
        detail: x.detail,
        status: x.status,
        at: iso(new Date(x.at)),
        linkId: x.link_id,
        inherited: x.inherited,
      })),
      nextCursor:
        rows.length > input.limit && last
          ? cursors.encode(listScope, { ts: last.cursor_ts, id: last.id })
          : null,
    };
  }

  /**
   * ADR-0121: on a successor, the tasks still linked to the requirement it replaces (and not yet
   * to it), each with whether it can be carried forward, and the decisions recorded so far.
   */
  async carryForwardView(scope: TenantScope, id: string): Promise<CarryView> {
    return withTenantTx(this.db, scope, (trx) => this.loadCarryForward(trx, id));
  }

  private async loadCarryForward(trx: Trx, id: string): Promise<CarryView> {
    const s = await trx
      .selectFrom('requirements')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!s) throw notFound();
    const p = s.replaces_id
      ? await trx
          .selectFrom('requirements')
          .selectAll()
          .where('id', '=', s.replaces_id)
          .executeTakeFirst()
      : undefined;
    if (!p)
      return {
        successor: carryRef(s),
        predecessor: null,
        candidates: [],
        records: [],
        followUps: [],
      };
    const tasks = await carryTasks(trx, p.id, s.id, null);
    const records = await trx
      .selectFrom('requirement_carry_forwards')
      .selectAll()
      .where('successor_id', '=', s.id)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    const followUps = await followUpsOf(trx, s.id);
    // ADR-0126: what a follow-up of a task that was accepted would be created next to.
    const accepted = await traceAcceptances(
      trx,
      tasks.map((t) => t.id),
    );
    return {
      successor: carryRef(s),
      predecessor: carryRef(p),
      candidates: tasks.map((t) => {
        const a = accepted.get(t.id);
        const f = followUps.find((x) => x.predecessorTaskId === t.id);
        return {
          taskId: t.id,
          title: t.title,
          state: t.state,
          projectId: t.project_id,
          eligibility: eligibilityOf(t, s.project_id),
          description: t.description,
          acceptanceCriteria: t.acceptance_criteria,
          acceptance: a
            ? {
                kind: a.kind,
                acceptedAt: a.acceptedAt,
                acceptedBy: a.acceptedBy,
                taskVersion: a.taskVersion,
                evidenceBasis: a.evidenceBasis,
                citedEvidenceIds: a.citedEvidenceIds,
                pullRequestNumber: a.pullRequestNumber,
                pullRequestHeadSha: a.pullRequestHeadSha,
                pullRequestSelection: a.pullRequestSelection,
              }
            : null,
          followUp: f ? { taskId: f.taskId, title: f.taskTitle } : null,
        };
      }),
      followUps,
      records: records.map((r) => ({
        id: r.id,
        predecessorId: r.predecessor_id,
        predecessorVersion: r.predecessor_version,
        successorId: r.successor_id,
        successorVersion: r.successor_version,
        taskIds: r.task_ids,
        createdBy: r.created_by,
        createdAt: iso(r.created_at),
      })),
    };
  }

  /**
   * ADR-0126: a fresh backlog task on this agreed successor, for a task of the predecessor that
   * can no longer be carried forward (it ran, is authorized to run, or is past ready). One
   * version-checked transaction: the task (with only the title, description and criteria the
   * person confirmed), its link to the successor and the provenance record. The successor and
   * predecessor are held as in `carryForward` (a supersession waits), and the predecessor task
   * `FOR SHARE`. Runs, run intents, evidence, approvals and acceptance stay with the original.
   */
  async createFollowUp(
    trx: Trx,
    ctx: Ctx,
    id: string,
    expected: number,
    input: In<typeof TaskFollowUpCreate>,
  ): Promise<In<typeof TaskFollowUp>> {
    const s = await trx
      .selectFrom('requirements')
      .selectAll()
      .where('id', '=', id)
      .forShare()
      .executeTakeFirst();
    if (!s) throw notFound();
    if (s.version !== expected) throw stale();
    if (!s.replaces_id)
      throw new DomainError(
        'requirement_successor_unavailable',
        `${s.key} replaces no requirement, so there is no earlier task to follow up.`,
      );
    if (s.status !== 'agreed')
      throw new DomainError(
        'requirement_successor_unavailable',
        `${s.key} is ${s.status}; follow-up tasks are created only on an agreed successor.`,
      );
    const p = await trx
      .selectFrom('requirements')
      .selectAll()
      .where('id', '=', s.replaces_id)
      .forShare()
      .executeTakeFirst();
    if (!p || p.status !== 'superseded' || p.supersession !== 'replaced')
      throw new DomainError(
        'requirement_successor_unavailable',
        `${s.key} does not replace a requirement that was replaced.`,
      );
    const source = input.predecessorTaskId.toLowerCase();
    await trx.selectFrom('tasks').select('id').where('id', '=', source).forShare().execute();
    const [t] = await carryTasks(trx, p.id, s.id, [source]);
    const refuse = (why: string) =>
      new DomainError('follow_up_source_ineligible', why, {
        errors: [{ path: 'predecessorTaskId', message: why }],
      });
    if (!t) throw refuse(`Not a task linked to ${p.key} and not to ${s.key}.`);
    const eligibility = eligibilityOf(t, s.project_id);
    if (eligibility === 'other_project')
      throw refuse(
        `This task is in another project; follow-ups are created in ${s.key}'s project.`,
      );
    if (eligibility === 'eligible')
      throw refuse(`This task has not started; carry it forward to ${s.key} instead.`);
    if ((await followUpsOf(trx, s.id)).some((f) => f.predecessorTaskId === source))
      throw refuse(`This task already has a follow-up on ${s.key}.`);
    const task = await trx
      .insertInto('tasks')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: s.company_id,
        project_id: s.project_id,
        title: input.title,
        description: input.description,
        acceptance_criteria: JSON.stringify(input.acceptanceCriteria),
        assignee_agent_id: null,
        source: 'human',
        created_by: ctx.scope.userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const link = await trx
      .insertInto('requirement_links')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: s.company_id,
        requirement_id: s.id,
        subject_type: 'task',
        subject_id: task.id,
        created_by: ctx.scope.userId,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();
    const record = await trx
      .insertInto('task_follow_ups')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: s.company_id,
        project_id: s.project_id,
        task_id: task.id,
        predecessor_task_id: source,
        requirement_id: s.id,
        requirement_version: s.version,
        predecessor_requirement_id: p.id,
        created_by: ctx.scope.userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow()
      .catch((e: unknown) => {
        if (isUniqueViolation(e)) throw refuse(`This task already has a follow-up on ${s.key}.`);
        if (isCheckViolation(e))
          throw refuse('The task or a requirement changed; reload and try again.');
        throw e;
      });
    await recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action: 'task.created',
      resourceType: 'task',
      resourceId: task.id,
      metadata: {
        projectId: s.project_id,
        title: task.title,
        source: task.source,
        followsTaskId: source,
        requirementId: s.id,
      },
      event: {
        type: 'TaskCreated',
        version: 1,
        payload: { taskId: task.id, projectId: s.project_id },
      },
    });
    await this.audit(
      trx,
      ctx,
      'requirement.task_followed_up',
      s.id,
      {
        followUpId: record.id,
        key: s.key,
        successorVersion: s.version,
        predecessorId: p.id,
        predecessorKey: p.key,
        predecessorTaskId: source,
        taskId: task.id,
        linkId: link.id,
      },
      'RequirementTaskFollowedUp',
      { requirementId: s.id, followUpId: record.id, taskId: task.id, predecessorTaskId: source },
    );
    return toFollowUp({ ...record, task_title: task.title });
  }

  /**
   * ADR-0121: links chosen unstarted tasks of the predecessor to this agreed successor too, and
   * records who decided it at which versions. The successor and its predecessor are held
   * (`FOR SHARE`: a supersession waits), then the tasks (`FOR UPDATE`: a run start or a run
   * intent waits); eligibility is decided on what those locks see. All or nothing. The
   * predecessor's links, receipts and plan snapshots are untouched.
   */
  async carryForward(
    trx: Trx,
    ctx: Ctx,
    id: string,
    expected: number,
    input: In<typeof RequirementCarryForwardCreate>,
  ): Promise<CarryView> {
    const s = await trx
      .selectFrom('requirements')
      .selectAll()
      .where('id', '=', id)
      .forShare()
      .executeTakeFirst();
    if (!s) throw notFound();
    if (s.version !== expected) throw stale();
    if (!s.replaces_id)
      throw new DomainError(
        'requirement_successor_unavailable',
        `${s.key} replaces no requirement, so there are no tasks to carry forward to it.`,
      );
    if (s.status !== 'agreed')
      throw new DomainError(
        'requirement_successor_unavailable',
        `${s.key} is ${s.status}; tasks are carried forward only to an agreed successor.`,
      );
    const p = await trx
      .selectFrom('requirements')
      .selectAll()
      .where('id', '=', s.replaces_id)
      .forShare()
      .executeTakeFirst();
    if (!p || p.status !== 'superseded' || p.supersession !== 'replaced')
      throw new DomainError(
        'requirement_successor_unavailable',
        `${s.key} does not replace a requirement that was replaced.`,
      );
    const wanted = [...new Set(input.taskIds.map((x) => x.toLowerCase()))].sort();
    // Lock order: by id, so two carry-forwards of overlapping tasks cannot deadlock.
    await trx
      .selectFrom('tasks')
      .select('id')
      .where('id', 'in', wanted)
      .orderBy('id')
      .forUpdate()
      .execute();
    const found = new Map((await carryTasks(trx, p.id, s.id, wanted)).map((t) => [t.id, t]));
    const already = new Set(
      (
        await trx
          .selectFrom('requirement_links')
          .select('subject_id')
          .where('requirement_id', '=', s.id)
          .where('subject_type', '=', 'task')
          .where('subject_id', 'in', wanted)
          .execute()
      ).map((l) => l.subject_id),
    );
    const errors: { path: string; message: string }[] = [];
    input.taskIds.forEach((raw, i) => {
      const tid = raw.toLowerCase();
      const t = found.get(tid);
      const why = already.has(tid)
        ? `This task is already linked to ${s.key}.`
        : !t
          ? `Not a task linked to ${p.key}.`
          : REASON[eligibilityOf(t, s.project_id)];
      if (why) errors.push({ path: `taskIds.${i}`, message: why });
    });
    if (errors.length)
      throw new DomainError(
        'carry_forward_task_ineligible',
        `Only unstarted tasks of this project that are linked to ${p.key} can be carried forward to ${s.key}: ${errors.map((e) => e.message).join(' ')}`,
        { errors },
      );
    const record = await trx
      .insertInto('requirement_carry_forwards')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: s.company_id,
        project_id: s.project_id,
        predecessor_id: p.id,
        predecessor_version: p.version,
        successor_id: s.id,
        successor_version: s.version,
        task_ids: wanted,
        created_by: ctx.scope.userId,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow()
      .catch((e: unknown) => {
        if (isCheckViolation(e))
          throw new DomainError(
            'carry_forward_task_ineligible',
            'A chosen task or requirement changed; reload and choose again.',
          );
        throw e;
      });
    const links = await trx
      .insertInto('requirement_links')
      .values(
        wanted.map((tid) => ({
          tenant_id: ctx.scope.tenantId,
          company_id: s.company_id,
          requirement_id: s.id,
          subject_type: 'task' as const,
          subject_id: tid,
          created_by: ctx.scope.userId,
        })),
      )
      .returning(['id', 'subject_id'])
      .execute();
    await this.audit(
      trx,
      ctx,
      'requirement.tasks_carried_forward',
      s.id,
      {
        carryForwardId: record.id,
        key: s.key,
        successorVersion: s.version,
        predecessorId: p.id,
        predecessorKey: p.key,
        predecessorVersion: p.version,
        taskIds: wanted,
        linkIds: links.map((l) => l.id),
      },
      'RequirementTasksCarriedForward',
      { requirementId: s.id, predecessorId: p.id, carryForwardId: record.id, taskIds: wanted },
    );
    return this.loadCarryForward(trx, id);
  }
}

type CarryView = In<typeof RequirementCarryForward>;
type Eligibility = In<typeof CarryForwardEligibility>;
const carryRef = (r: Selectable<RequirementsTable>) => ({
  id: r.id,
  key: r.key,
  statement: r.statement,
  status: r.status,
  version: r.version,
});
interface CarryTask {
  id: string;
  title: string;
  description: string;
  acceptance_criteria: string[];
  state: In<typeof TaskStateSchema>;
  project_id: string;
  has_run: boolean;
  intent: boolean;
  receipt: boolean;
}
/**
 * ADR-0121: tasks linked to the predecessor and not yet to the successor (optionally only these
 * ids), with what decides whether each one is still unstarted, oldest link first.
 */
async function carryTasks(
  trx: Trx,
  predecessorId: string,
  successorId: string,
  only: string[] | null,
): Promise<CarryTask[]> {
  if (only && only.length === 0) return [];
  const res = await sql<CarryTask>`
    SELECT t.id, t.title, t.description, t.acceptance_criteria, t.state, t.project_id,
           EXISTS (SELECT 1 FROM agent_runs r WHERE r.task_id = t.id) AS has_run,
           EXISTS (SELECT 1 FROM task_run_intents i
                    WHERE i.task_id = t.id AND i.state = 'active') AS intent,
           EXISTS (SELECT 1 FROM task_acceptance_receipts a WHERE a.task_id = t.id) AS receipt
      FROM requirement_links l JOIN tasks t ON t.id = l.subject_id
     WHERE l.requirement_id = ${predecessorId}::uuid AND l.subject_type = 'task'
       AND NOT EXISTS (SELECT 1 FROM requirement_links k
                        WHERE k.requirement_id = ${successorId}::uuid AND k.subject_type = 'task'
                          AND k.subject_id = t.id)
       ${only ? sql`AND t.id IN (${sql.join(only.map((x) => sql`${x}::uuid`))})` : sql``}
     ORDER BY l.created_at, l.id`.execute(trx);
  return res.rows;
}
const eligibilityOf = (t: CarryTask, projectId: string): Eligibility =>
  t.project_id !== projectId
    ? 'other_project'
    : (t.state !== 'proposed' && t.state !== 'ready') || t.receipt
      ? 'task_state'
      : t.has_run
        ? 'has_run'
        : t.intent
          ? 'launch_authorized'
          : 'eligible';
const REASON: Record<Eligibility, string | null> = {
  eligible: null,
  other_project: 'This task is in another project.',
  task_state: 'This task is no longer proposed or ready.',
  has_run: 'This task has already been run.',
  launch_authorized: 'This task has a run authorized to start.',
};

type FollowUpRow = Selectable<Schema['task_follow_ups']> & { task_title: string };
const toFollowUp = (r: FollowUpRow): In<typeof TaskFollowUp> => ({
  id: r.id,
  taskId: r.task_id,
  taskTitle: r.task_title,
  predecessorTaskId: r.predecessor_task_id,
  requirementId: r.requirement_id,
  requirementVersion: r.requirement_version,
  predecessorRequirementId: r.predecessor_requirement_id,
  createdBy: r.created_by,
  createdAt: iso(r.created_at),
});
/** ADR-0126: follow-up tasks created on this successor, oldest first. */
async function followUpsOf(trx: Trx, successorId: string) {
  const rows = await trx
    .selectFrom('task_follow_ups as f')
    .innerJoin('tasks as t', 't.id', 'f.task_id')
    .selectAll('f')
    .select('t.title as task_title')
    .where('f.requirement_id', '=', successorId)
    .orderBy('f.created_at')
    .orderBy('f.id')
    .execute();
  return rows.map(toFollowUp);
}
