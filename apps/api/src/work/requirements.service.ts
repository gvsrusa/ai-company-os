import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  Requirement,
  RequirementCreate,
  RequirementLink,
  RequirementLinkCreate,
  RequirementList,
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
/** Allowed status moves; mirrored by the requirement_status_guard trigger. */
const MOVES: Record<string, readonly string[]> = {
  draft: ['agreed', 'superseded'],
  agreed: ['superseded'],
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
      return {
        items: rows.map((r) => ({
          ...toRequirement(r),
          linkCount: r.link_count,
          trace: r.verified ? ('verified' as const) : ('unverified' as const),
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
          `${cur.key} is agreed; supersede it with a new requirement to change the statement.`,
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

  private async open(trx: Trx, id: string) {
    const r = await trx
      .selectFrom('requirements')
      .select(['id', 'company_id', 'key', 'status'])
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
   * the evidence recorded on all of them. `verified` needs an accepted task with evidence.
   */
  async trace(scope: TenantScope, id: string): Promise<In<typeof RequirementTrace>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const req = await trx
        .selectFrom('requirements')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!req) throw notFound();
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
              .select(['id', 'task_id', 'number', 'url', 'state', 'checks_status'])
              .where((eb) =>
                eb.or([
                  ...(ids('pull_request').length ? [eb('id', 'in', ids('pull_request'))] : []),
                  ...(taskIds.length ? [eb('task_id', 'in', taskIds)] : []),
                ]),
              )
              .orderBy('created_at')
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
      return {
        requirement: toRequirement(req),
        status: verified ? 'verified' : 'unverified',
        tasks: byId(tasks, ids('task')).map((t) => ({
          linkId: linkFor('task', t.id) as string,
          id: t.id,
          projectId: t.project_id,
          title: t.title,
          state: t.state,
          evidenceCount: t.evidence_count,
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
}
