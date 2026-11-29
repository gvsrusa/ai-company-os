import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import {
  BlueprintContent,
  BuiltinToolName,
  type Blueprint,
  type BlueprintCreate,
  type BlueprintDetail,
  type BlueprintPlan,
  type BlueprintPlanItem,
  type BlueprintVersion,
  type BlueprintVersionSummary,
} from '@aicos/contracts';
import {
  approvalPolicyWeakenings,
  BLUEPRINT_LIMITS,
  DEFAULT_APPROVAL_POLICY,
  DEFAULT_GATED_ENVIRONMENTS,
  DomainError,
  executionPolicyWeakenings,
} from '@aicos/domain';
import {
  isUniqueViolation,
  withTenantTx,
  type BlueprintVersionsTable,
  type BlueprintsTable,
  type DB as Schema,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { DEFAULT_POLICY } from '../runtime/runtime.service.js';
import { actionDef } from '../approvals/actions.js';
import { recordChange } from '../audit/record.js';
import type { ActorCtx } from '../common/actor-tx.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
type Content = In<typeof BlueprintContent>;
type Item = In<typeof BlueprintPlanItem>;

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
/** ADR-0154: the plan to apply is not the one the founder confirmed; nothing was written. */
const planChanged = () =>
  new DomainError(
    'blueprint_plan_changed',
    'The plan for this company changed since it was previewed, or the confirmation is for another company, version or policy choice. Nothing was changed; preview the plan again and confirm that version.',
  );
const sha256 = (s: string) => `sha256:${createHash('sha256').update(s).digest('hex')}`;
const BUILTIN = new Set<string>(BuiltinToolName.options);

/** JSON with object keys sorted, so equal content always has the same digest. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v);
}

/** Parents before children (input is acyclic: the database refuses cycles). */
function parentsFirst<T extends { key: string }>(items: T[], parent: (t: T) => string | null): T[] {
  const byKey = new Map(items.map((i) => [i.key, i]));
  const out: T[] = [];
  const seen = new Set<string>();
  const visit = (i: T) => {
    if (seen.has(i.key)) return;
    seen.add(i.key);
    const p = parent(i);
    const pi = p ? byKey.get(p) : undefined;
    if (pi) visit(pi);
    out.push(i);
  };
  for (const i of items) visit(i);
  return out;
}

const counts = (c: Content) => ({
  departments: c.departments.length,
  agents: c.agents.length,
  projects: c.projects.length,
  requirements: c.projects.reduce((n, p) => n + p.requirements.length, 0),
  tasks: c.projects.reduce((n, p) => n + p.tasks.length, 0),
  approvalPolicies: c.approvalPolicies.length,
  executionPolicy: c.executionPolicy !== null,
});

const toBlueprint = (
  b: Selectable<BlueprintsTable>,
  latest: number | null,
): In<typeof Blueprint> => ({
  id: b.id,
  companyId: b.company_id,
  name: b.name,
  description: b.description,
  createdBy: b.created_by,
  createdAt: b.created_at.toISOString(),
  latestVersion: latest,
});

const toSummary = (v: Selectable<BlueprintVersionsTable>): In<typeof BlueprintVersionSummary> => ({
  id: v.id,
  blueprintId: v.blueprint_id,
  number: v.number,
  digest: v.digest,
  capturedFromCompanyId: v.captured_from_company_id,
  createdBy: v.created_by,
  createdAt: v.created_at.toISOString(),
  counts: counts(BlueprintContent.parse(v.content)),
});

/**
 * Company/department blueprints (ORG-006; ADR-0042). Capture reads a company's structure into an
 * immutable, digested version; apply creates in one transaction what a target company of the same
 * tenant is missing. Every created object carries the version and its template key (unique per
 * company), so re-applying finds it and creates nothing. Policies a company already set are kept.
 */
@Injectable()
export class BlueprintsService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  private audit(
    trx: Trx,
    ctx: ActorCtx,
    action: string,
    type: string,
    id: string,
    metadata: Record<string, unknown>,
    event: string,
  ) {
    return recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      actorType: ctx.actorType ?? 'human',
      correlationId: ctx.correlationId,
      action,
      resourceType: type,
      resourceId: id,
      metadata,
      event: { type: event, version: 1, payload: { id, ...metadata } },
    });
  }

  private async company(trx: Trx, companyId: string) {
    const c = await trx
      .selectFrom('companies')
      .select('id')
      .where('id', '=', companyId)
      .executeTakeFirst();
    if (!c) throw notFound();
  }

  // ------------------------------------------------------------------ blueprints
  async create(trx: Trx, ctx: ActorCtx, companyId: string, input: In<typeof BlueprintCreate>) {
    await this.company(trx, companyId);
    let row: Selectable<BlueprintsTable>;
    try {
      row = await trx
        .insertInto('blueprints')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: companyId,
          name: input.name,
          description: input.description,
          created_by: ctx.scope.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      if (isUniqueViolation(e))
        throw new DomainError(
          'conflict',
          'A blueprint with this name already exists in the company.',
        );
      throw e;
    }
    await this.audit(
      trx,
      ctx,
      'blueprint.created',
      'blueprint',
      row.id,
      { companyId, name: row.name },
      'BlueprintCreated',
    );
    return toBlueprint(row, null);
  }

  /** Every blueprint of the tenant: any company may apply them (never another tenant's). */
  async list(scope: TenantScope) {
    return withTenantTx(this.db, scope, async (trx) => {
      const rows = await trx
        .selectFrom('blueprints as b')
        .selectAll('b')
        .select((eb) =>
          eb
            .selectFrom('blueprint_versions as v')
            .select((e) => e.fn.max<number>('v.number').as('n'))
            .whereRef('v.blueprint_id', '=', 'b.id')
            .as('latest'),
        )
        .orderBy('b.name')
        .limit(500)
        .execute();
      return { items: rows.map((r) => toBlueprint(r, r.latest ?? null)) };
    });
  }

  async get(scope: TenantScope, id: string): Promise<In<typeof BlueprintDetail>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const b = await trx
        .selectFrom('blueprints')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!b) throw notFound();
      const versions = await trx
        .selectFrom('blueprint_versions')
        .selectAll()
        .where('blueprint_id', '=', id)
        .orderBy('number', 'desc')
        .execute();
      return {
        blueprint: toBlueprint(b, versions[0]?.number ?? null),
        versions: versions.map(toSummary),
      };
    });
  }

  async version(scope: TenantScope, id: string): Promise<In<typeof BlueprintVersion>> {
    const v = await withTenantTx(this.db, scope, (trx) =>
      trx.selectFrom('blueprint_versions').selectAll().where('id', '=', id).executeTakeFirst(),
    );
    if (!v) throw notFound();
    return { ...toSummary(v), content: BlueprintContent.parse(v.content) };
  }

  // ------------------------------------------------------------------ capture
  /** Reads the company's current structure. Never people, secrets, pools or connection tools. */
  async readCompany(trx: Trx, companyId: string): Promise<Content> {
    const limit = (what: string, n: number, max: number) => {
      if (n > max)
        throw new DomainError(
          'conflict',
          `The company has ${n} ${what}; a blueprint holds at most ${max}.`,
        );
    };
    const depts = await trx
      .selectFrom('departments')
      .select(['id', 'slug', 'name', 'parent_department_id'])
      .where('company_id', '=', companyId)
      .orderBy('slug')
      .execute();
    limit('departments', depts.length, BLUEPRINT_LIMITS.departments);
    const deptKey = new Map(depts.map((d) => [d.id, `department:${d.slug}`]));
    const departments = parentsFirst(
      depts.map((d) => ({
        key: `department:${d.slug}`,
        slug: d.slug,
        name: d.name,
        parentKey: d.parent_department_id ? (deptKey.get(d.parent_department_id) ?? null) : null,
      })),
      (d) => d.parentKey,
    );
    const agentRows = await trx
      .selectFrom('agents')
      .select([
        'id',
        'slug',
        'name',
        'role_title',
        'instructions',
        'allowed_tools',
        'model_routes',
        'design_role',
        'department_id',
        'reports_to_agent_id',
      ])
      .where('company_id', '=', companyId)
      .where('status', '<>', 'retired')
      .orderBy('slug')
      .execute();
    limit('agents', agentRows.length, BLUEPRINT_LIMITS.agents);
    const agentKey = new Map(agentRows.map((a) => [a.id, `agent:${a.slug}`]));
    const agents = parentsFirst(
      agentRows.map((a) => ({
        key: `agent:${a.slug}`,
        slug: a.slug,
        name: a.name,
        roleTitle: a.role_title,
        instructions: a.instructions,
        // Integration tools name this company's connections: they do not travel.
        allowedTools: a.allowed_tools.filter((t) => BUILTIN.has(t)) as In<typeof BuiltinToolName>[],
        modelRoutes: a.model_routes,
        designRole: a.design_role,
        departmentKey: a.department_id ? (deptKey.get(a.department_id) ?? null) : null,
        reportsToKey: a.reports_to_agent_id ? (agentKey.get(a.reports_to_agent_id) ?? null) : null,
      })),
      (a) => a.reportsToKey,
    );
    const ep = await trx
      .selectFrom('execution_policies')
      .selectAll()
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    const executionPolicy = ep
      ? {
          allowedTools: ep.allowed_tools.filter((t) => BUILTIN.has(t)),
          allowedModelRoutes: ep.allowed_model_routes,
          maxSteps: ep.max_steps,
          maxToolCalls: ep.max_tool_calls,
          maxTotalTokens: ep.max_total_tokens,
          maxDurationSeconds: ep.max_duration_seconds,
          maxCostMicros: Number(ep.max_cost_micros),
          routing: ep.routing,
          sandboxNetwork: ep.sandbox_network,
        }
      : null;
    const approvalPolicies = (
      await trx
        .selectFrom('approval_policies')
        .selectAll()
        .where('company_id', '=', companyId)
        .orderBy('action')
        .execute()
    ).map((p) => ({
      action: p.action,
      requiredApprovals: p.required_approvals,
      approverRole: p.approver_role,
      expiresAfterHours: p.expires_after_hours,
      gatedEnvironments: p.gated_environments,
    }));
    const projectRows = await trx
      .selectFrom('projects')
      .select(['id', 'slug', 'name', 'description'])
      .where('company_id', '=', companyId)
      .where('status', '<>', 'archived')
      .orderBy('slug')
      .execute();
    limit('projects', projectRows.length, BLUEPRINT_LIMITS.projects);
    const projects = [];
    for (const p of projectRows) {
      const pk = `project:${p.slug}`;
      const reqs = await trx
        .selectFrom('requirements')
        .select(['id', 'statement', 'rationale', 'blueprint_key'])
        .where('project_id', '=', p.id)
        .where('status', '<>', 'superseded')
        .orderBy('seq')
        .execute();
      limit(`requirements in ${p.slug}`, reqs.length, BLUEPRINT_LIMITS.requirementsPerProject);
      // Task templates: work people planned (or a blueprint created), not generated or imported
      // work (incidents, capability requests, tracker issues with untrusted text).
      const tasks = await trx
        .selectFrom('tasks')
        .select(['id', 'title', 'description', 'acceptance_criteria', 'blueprint_key'])
        .where('project_id', '=', p.id)
        .where('source', 'in', ['human', 'blueprint'])
        .where('state', '<>', 'cancelled')
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('tracker_links as l')
                .select('l.id')
                .whereRef('l.task_id', '=', 'tasks.id')
                .where('l.tracker_text_at', 'is not', null),
            ),
          ),
        )
        .orderBy('created_at')
        .orderBy('id')
        .execute();
      limit(`tasks in ${p.slug}`, tasks.length, BLUEPRINT_LIMITS.tasksPerProject);
      projects.push({
        key: pk,
        slug: p.slug,
        name: p.name,
        description: p.description,
        requirements: reqs.map((r) => ({
          key: r.blueprint_key ?? `${pk}/requirement:${r.id}`,
          statement: r.statement,
          rationale: r.rationale,
        })),
        tasks: tasks.map((t) => ({
          key: t.blueprint_key ?? `${pk}/task:${t.id}`,
          title: t.title,
          description: t.description,
          acceptanceCriteria: t.acceptance_criteria,
        })),
      });
    }
    return BlueprintContent.parse({
      format: 1,
      departments,
      agents,
      executionPolicy,
      approvalPolicies,
      projects,
    });
  }

  async capture(
    trx: Trx,
    ctx: ActorCtx,
    companyId: string,
    blueprintId: string,
  ): Promise<In<typeof BlueprintVersionSummary>> {
    await this.company(trx, companyId);
    const bp = await trx
      .selectFrom('blueprints')
      .select(['id', 'company_id'])
      .where('id', '=', blueprintId)
      .executeTakeFirst();
    // A blueprint is captured from the company that owns it.
    if (!bp || bp.company_id !== companyId) throw notFound();
    const content = await this.readCompany(trx, companyId);
    const last = await trx
      .selectFrom('blueprint_versions')
      .select((e) => e.fn.max<number>('number').as('n'))
      .where('blueprint_id', '=', blueprintId)
      .executeTakeFirst();
    let v: Selectable<BlueprintVersionsTable>;
    try {
      v = await trx
        .insertInto('blueprint_versions')
        .values({
          tenant_id: ctx.scope.tenantId,
          blueprint_id: blueprintId,
          number: (last?.n ?? 0) + 1,
          captured_from_company_id: companyId,
          content: JSON.stringify(content),
          digest: sha256(canonicalJson(content)),
          created_by: ctx.scope.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      if (isUniqueViolation(e))
        throw new DomainError(
          'conflict',
          'Another capture of this blueprint finished first. Retry.',
        );
      throw e;
    }
    await this.audit(
      trx,
      ctx,
      'blueprint.captured',
      'blueprint',
      blueprintId,
      { versionId: v.id, number: v.number, digest: v.digest, companyId, ...counts(content) },
      'BlueprintVersionCaptured',
    );
    return toSummary(v);
  }

  // ------------------------------------------------------------------ apply
  /**
   * Plans (and unless `dryRun`, applies) a version to a company, in the caller's transaction. A
   * slug held by an object that did not come from this template key is a conflict: nothing is
   * applied while any remain. ADR-0154: an apply carries the `planDigest` of the dry run the
   * founder confirmed; the plan is recomputed here, under the same per-company lock (and row
   * locks on the policies it reads) the writes use, and nothing is written unless its digest is
   * the confirmed one. A write that still collides with a concurrent change (a policy or slug
   * created meanwhile) refuses the whole apply the same way.
   */
  async apply(
    trx: Trx,
    ctx: ActorCtx,
    companyId: string,
    versionId: string,
    dryRun: boolean,
    allowWeakerPolicies = false,
    confirmedDigest?: string,
  ): Promise<In<typeof BlueprintPlan>> {
    await this.company(trx, companyId);
    const v = await trx
      .selectFrom('blueprint_versions')
      .selectAll()
      .where('id', '=', versionId)
      .executeTakeFirst();
    if (!v) throw notFound();
    const content = BlueprintContent.parse(v.content);
    // Serializes applies to one company, so two cannot both plan "create" for the same key.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`blueprint-apply:${companyId}`}, 0))`.execute(
      trx,
    );

    const items: Item[] = [];
    const ids = new Map<string, string | null>();
    const existing = async (
      table: 'departments' | 'agents' | 'projects' | 'requirements' | 'tasks',
      key: string,
    ) =>
      trx
        .selectFrom(table)
        .select('id')
        .where('company_id', '=', companyId)
        .where('blueprint_key', '=', key)
        .executeTakeFirst();
    const bySlug = (table: 'departments' | 'agents' | 'projects', slug: string) =>
      trx
        .selectFrom(table)
        .select('id')
        .where('company_id', '=', companyId)
        .where('slug', '=', slug)
        .executeTakeFirst();
    const planSlugged = async (
      kind: 'department' | 'agent' | 'project',
      table: 'departments' | 'agents' | 'projects',
      key: string,
      slug: string,
    ) => {
      const hit = await existing(table, key);
      if (hit) {
        ids.set(key, hit.id);
        // A retired agent or archived project is not built on: naming it beats reviving it.
        const closed =
          table === 'agents'
            ? (
                await trx
                  .selectFrom('agents')
                  .select('status')
                  .where('id', '=', hit.id)
                  .executeTakeFirstOrThrow()
              ).status === 'retired' && 'retired'
            : table === 'projects'
              ? (
                  await trx
                    .selectFrom('projects')
                    .select('status')
                    .where('id', '=', hit.id)
                    .executeTakeFirstOrThrow()
                ).status === 'archived' && 'archived'
              : false;
        if (closed)
          return items.push({
            kind,
            key,
            action: 'conflict',
            id: hit.id,
            detail: `The ${kind} "${slug}" created from this blueprint is ${closed}; it is not reused.`,
          });
        return items.push({ kind, key, action: 'present', id: hit.id, detail: null });
      }
      const taken = await bySlug(table, slug);
      if (taken) {
        ids.set(key, taken.id);
        return items.push({
          kind,
          key,
          action: 'conflict',
          id: taken.id,
          detail: `The slug "${slug}" is already used by another ${kind} of this company.`,
        });
      }
      ids.set(key, null);
      return items.push({ kind, key, action: 'create', id: null, detail: null });
    };
    for (const d of content.departments)
      await planSlugged('department', 'departments', d.key, d.slug);
    for (const a of content.agents) await planSlugged('agent', 'agents', a.key, a.slug);
    const ep = content.executionPolicy
      ? await trx
          .selectFrom('execution_policies')
          .selectAll()
          .where('company_id', '=', companyId)
          .forUpdate()
          .executeTakeFirst()
      : undefined;
    // Weaker than what the company enforces now (its defaults) is never applied silently.
    const weakened = new Map<string, string[]>();
    const weakerPlan = (key: string, weaker: string[]): Pick<Item, 'action' | 'detail'> => {
      if (!weaker.length) return { action: 'create', detail: null };
      weakened.set(key, weaker);
      const detail = `weakens default: ${weaker.join('; ')}`;
      return allowWeakerPolicies
        ? { action: 'create', detail: `${detail} (allowed by allowWeakerPolicies)` }
        : {
            action: 'weakens',
            detail: `${detail}. Not applied; set allowWeakerPolicies to apply it.`,
          };
    };
    if (content.executionPolicy) {
      const want = content.executionPolicy;
      const same =
        ep &&
        canonicalJson([
          ep.allowed_tools,
          ep.allowed_model_routes,
          ep.max_steps,
          ep.max_tool_calls,
          ep.max_total_tokens,
          ep.max_duration_seconds,
          Number(ep.max_cost_micros),
          ep.routing,
        ]) ===
          canonicalJson([
            want.allowedTools,
            want.allowedModelRoutes,
            want.maxSteps,
            want.maxToolCalls,
            want.maxTotalTokens,
            want.maxDurationSeconds,
            want.maxCostMicros,
            want.routing,
          ]);
      items.push({
        kind: 'execution_policy',
        key: 'execution_policy',
        id: null,
        ...(!ep
          ? weakerPlan('execution_policy', executionPolicyWeakenings(DEFAULT_POLICY, want))
          : same
            ? { action: 'present' as const, detail: null }
            : {
                action: 'kept' as const,
                detail: 'The company has its own execution policy; it is kept.',
              }),
      });
    }
    for (const p of content.approvalPolicies) {
      const cur = await trx
        .selectFrom('approval_policies')
        .selectAll()
        .where('company_id', '=', companyId)
        .where('action', '=', p.action)
        .forUpdate()
        .executeTakeFirst();
      const same =
        cur &&
        cur.required_approvals === p.requiredApprovals &&
        cur.approver_role === p.approverRole &&
        cur.expires_after_hours === p.expiresAfterHours &&
        canonicalJson(cur.gated_environments) === canonicalJson(p.gatedEnvironments);
      const key = `approval_policy:${p.action}`;
      const def = actionDef(p.action)?.defaultPolicy ?? DEFAULT_APPROVAL_POLICY;
      items.push({
        kind: 'approval_policy',
        key,
        id: null,
        ...(!cur
          ? weakerPlan(
              key,
              approvalPolicyWeakenings(
                {
                  ...def,
                  gatedEnvironments:
                    p.action === 'deployment.promote' ? DEFAULT_GATED_ENVIRONMENTS : null,
                },
                p.action === 'deployment.promote' ? p : { ...p, gatedEnvironments: null },
                DEFAULT_GATED_ENVIRONMENTS,
              ),
            )
          : same
            ? { action: 'present' as const, detail: null }
            : {
                action: 'kept' as const,
                detail: 'The company has its own policy for this action; it is kept.',
              }),
      });
    }
    for (const p of content.projects) {
      await planSlugged('project', 'projects', p.key, p.slug);
      for (const r of p.requirements) {
        const hit = await existing('requirements', r.key);
        ids.set(r.key, hit?.id ?? null);
        items.push({
          kind: 'requirement',
          key: r.key,
          action: hit ? 'present' : 'create',
          id: hit?.id ?? null,
          detail: null,
        });
      }
      for (const t of p.tasks) {
        const hit = await existing('tasks', t.key);
        ids.set(t.key, hit?.id ?? null);
        items.push({
          kind: 'task',
          key: t.key,
          action: hit ? 'present' : 'create',
          id: hit?.id ?? null,
          detail: null,
        });
      }
    }
    const tally = (a: Item['action']) => items.filter((i) => i.action === a).length;
    const planDigest = sha256(
      canonicalJson({
        v: 1,
        tenantId: ctx.scope.tenantId,
        companyId,
        versionId,
        versionDigest: v.digest,
        allowWeakerPolicies,
        items: items.map((i) => [i.kind, i.key, i.action, i.id, i.detail]),
      }),
    );
    const plan = (applicationId: string | null): In<typeof BlueprintPlan> => ({
      companyId,
      versionId,
      digest: v.digest,
      dryRun,
      items,
      created: tally('create'),
      present: tally('present'),
      kept: tally('kept'),
      weakens: weakened.size,
      conflicts: tally('conflict'),
      applicationId,
      allowWeakerPolicies,
      planDigest,
    });
    if (dryRun) return plan(null);
    if (confirmedDigest !== planDigest) throw planChanged();
    const conflicts = items.filter((i) => i.action === 'conflict');
    if (conflicts.length)
      throw new DomainError(
        'conflict',
        `The blueprint cannot be applied: ${conflicts.length} conflict(s). Nothing was changed; see a dry run for the plan.`,
        { errors: conflicts.map((c) => ({ path: c.key, message: c.detail ?? 'conflict' })) },
      );

    // A row a concurrent change created after the plan was read (a policy set, a slug taken)
    // collides here; the whole apply is refused and the transaction leaves everything untouched.
    try {
      const mark = { blueprint_version_id: versionId };
      const create = (key: string) => items.find((i) => i.key === key)?.action === 'create';
      const created = (key: string, id: string) => {
        ids.set(key, id);
        const it = items.find((i) => i.key === key);
        if (it) it.id = id;
      };
      const audit = (
        action: string,
        type: string,
        id: string,
        meta: Record<string, unknown>,
        event: string,
      ) =>
        this.audit(trx, ctx, action, type, id, { ...meta, blueprintVersionId: versionId }, event);

      for (const d of content.departments) {
        if (!create(d.key)) continue;
        const row = await trx
          .insertInto('departments')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: companyId,
            slug: d.slug,
            name: d.name,
            parent_department_id: d.parentKey ? (ids.get(d.parentKey) ?? null) : null,
            ...mark,
            blueprint_key: d.key,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        created(d.key, row.id);
        await audit(
          'department.created',
          'department',
          row.id,
          { slug: d.slug, companyId },
          'DepartmentCreated',
        );
      }
      for (const a of content.agents) {
        if (!create(a.key)) continue;
        const row = await trx
          .insertInto('agents')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: companyId,
            department_id: a.departmentKey ? (ids.get(a.departmentKey) ?? null) : null,
            reports_to_agent_id: a.reportsToKey ? (ids.get(a.reportsToKey) ?? null) : null,
            slug: a.slug,
            name: a.name,
            role_title: a.roleTitle,
            instructions: a.instructions,
            instructions_digest: sha256(a.instructions),
            allowed_tools: a.allowedTools,
            model_routes: a.modelRoutes,
            // Platform workers: a private pool is bound to one company and never travels.
            worker_pool_id: null,
            design_role: a.designRole,
            created_by: ctx.scope.userId,
            ...mark,
            blueprint_key: a.key,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        created(a.key, row.id);
        await audit(
          'agent.created',
          'agent',
          row.id,
          { slug: a.slug, allowedTools: a.allowedTools, modelRoutes: a.modelRoutes, companyId },
          'AgentCreated',
        );
      }
      if (content.executionPolicy && create('execution_policy')) {
        const p = content.executionPolicy;
        await trx
          .insertInto('execution_policies')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: companyId,
            allowed_tools: p.allowedTools,
            allowed_model_routes: p.allowedModelRoutes,
            max_steps: p.maxSteps,
            max_tool_calls: p.maxToolCalls,
            max_total_tokens: p.maxTotalTokens,
            max_duration_seconds: p.maxDurationSeconds,
            max_cost_micros: p.maxCostMicros,
            routing: p.routing,
            updated_by: ctx.scope.userId,
            updated_at: new Date(),
          })
          .execute();
        await audit(
          'execution_policy.updated',
          'company',
          companyId,
          { ...p, version: 1 },
          'ExecutionPolicyUpdated',
        );
        const w = weakened.get('execution_policy');
        if (w)
          await audit(
            'blueprint.policy_weakened',
            'company',
            companyId,
            { policy: 'execution_policy', weakens: w },
            'BlueprintPolicyWeakened',
          );
      }
      for (const p of content.approvalPolicies) {
        if (!create(`approval_policy:${p.action}`)) continue;
        await trx
          .insertInto('approval_policies')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: companyId,
            action: p.action,
            required_approvals: p.requiredApprovals,
            approver_role: p.approverRole,
            expires_after_hours: p.expiresAfterHours,
            gated_environments: p.gatedEnvironments,
            updated_by: ctx.scope.userId,
            updated_at: new Date(),
          })
          .execute();
        await audit(
          'approval_policy.updated',
          'company',
          companyId,
          { ...p, from: 0, to: 1 },
          'ApprovalPolicyUpdated',
        );
        const w = weakened.get(`approval_policy:${p.action}`);
        if (w)
          await audit(
            'blueprint.policy_weakened',
            'company',
            companyId,
            { policy: `approval_policy:${p.action}`, weakens: w },
            'BlueprintPolicyWeakened',
          );
      }
      for (const p of content.projects) {
        if (create(p.key)) {
          const row = await trx
            .insertInto('projects')
            .values({
              tenant_id: ctx.scope.tenantId,
              company_id: companyId,
              slug: p.slug,
              name: p.name,
              description: p.description,
              ...mark,
              blueprint_key: p.key,
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          created(p.key, row.id);
          await audit(
            'project.created',
            'project',
            row.id,
            { slug: p.slug, companyId },
            'ProjectCreated',
          );
        }
        const projectId = ids.get(p.key);
        if (!projectId)
          throw new Error(`blueprint apply: project ${p.key} was neither found nor created`);
        for (const r of p.requirements) {
          if (!create(r.key)) continue;
          const row = await trx
            .insertInto('requirements')
            .values({
              tenant_id: ctx.scope.tenantId,
              company_id: companyId,
              project_id: projectId,
              statement: r.statement,
              rationale: r.rationale,
              created_by: ctx.scope.userId,
              ...mark,
              blueprint_key: r.key,
            })
            .returning(['id', 'key'])
            .executeTakeFirstOrThrow();
          created(r.key, row.id);
          await audit(
            'requirement.created',
            'requirement',
            row.id,
            { projectId, key: row.key },
            'RequirementCreated',
          );
        }
        for (const t of p.tasks) {
          if (!create(t.key)) continue;
          const row = await trx
            .insertInto('tasks')
            .values({
              tenant_id: ctx.scope.tenantId,
              company_id: companyId,
              project_id: projectId,
              title: t.title,
              description: t.description,
              acceptance_criteria: JSON.stringify(t.acceptanceCriteria),
              assignee_agent_id: null,
              source: 'blueprint',
              source_ref: versionId,
              created_by: ctx.scope.userId,
              ...mark,
              blueprint_key: t.key,
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          created(t.key, row.id);
          await audit(
            'task.created',
            'task',
            row.id,
            { projectId, title: t.title, source: 'blueprint', sourceRef: versionId },
            'TaskCreated',
          );
        }
      }
      const app = await trx
        .insertInto('blueprint_applications')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: companyId,
          blueprint_version_id: versionId,
          created_count: tally('create'),
          present_count: tally('present'),
          kept_count: tally('kept'),
          applied_by: ctx.scope.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'blueprint.applied',
        'company',
        companyId,
        {
          versionId,
          digest: v.digest,
          applicationId: app.id,
          created: tally('create'),
          present: tally('present'),
          kept: tally('kept'),
        },
        'BlueprintApplied',
      );
      return plan(app.id);
    } catch (e) {
      if (isUniqueViolation(e)) throw planChanged();
      throw e;
    }
  }
}
