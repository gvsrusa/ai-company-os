import type { Transaction } from 'kysely';
import { can } from '@aicos/authz';
import { isRole, type Role } from '@aicos/domain';
import type { DB as Schema } from '@aicos/database';

/**
 * Who a ready plan draft waits for (ADR-0095): its creator while they are an active member who
 * may apply plans (`task.write`); otherwise owners and admins.
 */
export function creatorMayApply(creator: { role: string | null; state: string | null }): boolean {
  return creator.state === 'active' && isRole(creator.role) && can(creator.role, 'task.write');
}

export interface PlanReady {
  draftId: string;
  draftVersion: number;
  companyId: string;
  projectId: string;
  objectiveId: string;
  title: string;
  detail: string;
  /** True: routed to the caller as its creator; false: to the caller as an owner/admin. */
  creator: boolean;
  since: Date;
}

/**
 * Ready plan drafts the caller should decide (ADR-0095), read from the drafts themselves on every
 * call: generated (`ready`), not applied, cancelled or failed, and not dismissed by the caller at
 * the draft's current version. A draft whose objective changed, or whose project was unlinked,
 * still appears, with why it can no longer be applied. Reading writes nothing.
 */
export async function plansReady(
  trx: Transaction<Schema>,
  userId: string,
  callerRole: Role,
  /** ADR-0112: one draft only (the push sender's record lookup). */
  opts: { draftId?: string | undefined } = {},
): Promise<PlanReady[]> {
  if (!can(callerRole, 'task.write')) return [];
  const rows = await trx
    .selectFrom('plan_drafts as d')
    .innerJoin('objectives as o', (j) =>
      j.onRef('o.tenant_id', '=', 'd.tenant_id').onRef('o.id', '=', 'd.objective_id'),
    )
    .innerJoin('projects as p', (j) =>
      j.onRef('p.tenant_id', '=', 'd.tenant_id').onRef('p.id', '=', 'd.project_id'),
    )
    .leftJoin('memberships as m', (j) =>
      j.onRef('m.tenant_id', '=', 'd.tenant_id').onRef('m.user_id', '=', 'd.created_by'),
    )
    .select([
      'd.id',
      'd.version',
      'd.company_id',
      'd.project_id',
      'd.project_name',
      'd.objective_id',
      'd.objective_version',
      'd.planner_name',
      'd.created_by',
      'd.generated_at',
      'd.updated_at',
      'o.title as objective_title',
      'o.version as objective_now',
      'p.objective_id as project_objective',
      'm.role as creator_role',
      'm.state as creator_state',
    ])
    .select((eb) =>
      eb
        .selectFrom('plan_draft_tasks as t')
        .whereRef('t.draft_id', '=', 'd.id')
        .where('t.selected', '=', true)
        .select((e) => e.fn.countAll<string>().as('n'))
        .as('selected'),
    )
    .where('d.status', '=', 'ready')
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('plan_draft_queue_dismissals as x')
            .select('x.draft_id')
            .whereRef('x.tenant_id', '=', 'd.tenant_id')
            .whereRef('x.draft_id', '=', 'd.id')
            .whereRef('x.draft_version', '=', 'd.version')
            .where('x.user_id', '=', userId),
        ),
      ),
    )
    .$if(opts.draftId !== undefined, (q) => q.where('d.id', '=', opts.draftId ?? ''))
    .orderBy('d.created_at')
    .orderBy('d.id')
    .execute();
  const out: PlanReady[] = [];
  for (const d of rows) {
    const creatorActs = creatorMayApply({ role: d.creator_role, state: d.creator_state });
    if (creatorActs ? d.created_by !== userId : callerRole !== 'owner' && callerRole !== 'admin')
      continue;
    const n = Number(d.selected ?? 0);
    const tasks = `${n} ${n === 1 ? 'task' : 'tasks'}`;
    const detail =
      d.objective_now !== d.objective_version
        ? `The objective changed since this plan was drafted (v${d.objective_version}, now v${d.objective_now}). It can no longer be applied; draft a new plan from the current objective, or dismiss this item.`
        : d.project_objective !== d.objective_id
          ? `${d.project_name} is no longer linked to this objective, so this plan cannot be applied. Dismiss it, or draft a plan for a linked project.`
          : `${d.planner_name} proposed a plan for ${d.project_name} with ${tasks} included. Review it, then apply it to create them as proposed tasks; nothing starts until you do.`;
    const routing = creatorActs
      ? ''
      : ' The person who drafted it can no longer apply plans here, so it falls to admins and owners.';
    out.push({
      draftId: d.id,
      draftVersion: d.version,
      companyId: d.company_id,
      projectId: d.project_id,
      objectiveId: d.objective_id,
      title: `Task plan for ${d.objective_title}`,
      detail: detail + routing,
      creator: creatorActs,
      since: d.generated_at ?? d.updated_at,
    });
  }
  return out;
}

/**
 * Whether the caller receives this draft's queue item (the same routing as `plansReady`); a
 * dismissal is accepted only from a recipient.
 */
export async function receivesPlan(
  trx: Transaction<Schema>,
  draft: { tenant_id: string; created_by: string },
  userId: string,
  callerRole: Role,
): Promise<boolean> {
  if (!can(callerRole, 'task.write')) return false;
  const m = await trx
    .selectFrom('memberships')
    .select(['role', 'state'])
    .where('tenant_id', '=', draft.tenant_id)
    .where('user_id', '=', draft.created_by)
    .executeTakeFirst();
  return creatorMayApply({ role: m?.role ?? null, state: m?.state ?? null })
    ? draft.created_by === userId
    : callerRole === 'owner' || callerRole === 'admin';
}

export interface PlanFailed {
  draftId: string;
  draftVersion: number;
  companyId: string;
  projectId: string;
  objectiveId: string;
  title: string;
  detail: string;
  /** True: routed to the caller as its creator; false: to the caller as an owner/admin. */
  creator: boolean;
  since: Date;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Plans whose generation failed (ADR-0103), with the reason recorded by the worker, the dispatch
 * or the reconciler; read from the drafts on every call, routed as `plansReady`. A failed draft
 * leaves the queue once it is generated again (`retry_of`), once a newer plan for the same
 * objective and project exists (the founder already drafted again), or when the caller dismisses
 * it at its version. A cancelled draft is never `failed`, so it never appears. Reading writes
 * nothing.
 */
export async function plansFailed(
  trx: Transaction<Schema>,
  userId: string,
  callerRole: Role,
  /** ADR-0112: one draft only (the push sender's record lookup). */
  opts: { draftId?: string | undefined } = {},
): Promise<PlanFailed[]> {
  if (!can(callerRole, 'task.write')) return [];
  const rows = await trx
    .selectFrom('plan_drafts as d')
    .innerJoin('objectives as o', (j) =>
      j.onRef('o.tenant_id', '=', 'd.tenant_id').onRef('o.id', '=', 'd.objective_id'),
    )
    .leftJoin('memberships as m', (j) =>
      j.onRef('m.tenant_id', '=', 'd.tenant_id').onRef('m.user_id', '=', 'd.created_by'),
    )
    .select([
      'd.id',
      'd.version',
      'd.company_id',
      'd.project_id',
      'd.project_name',
      'd.objective_id',
      'd.planner_name',
      'd.failure_reason',
      'd.created_by',
      'd.updated_at',
      'o.title as objective_title',
      'm.role as creator_role',
      'm.state as creator_state',
    ])
    .where('d.status', '=', 'failed')
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('plan_drafts as n')
            .select('n.id')
            .whereRef('n.tenant_id', '=', 'd.tenant_id')
            .where((w) =>
              w.or([
                w('n.retry_of', '=', w.ref('d.id')),
                w.and([
                  w('n.objective_id', '=', w.ref('d.objective_id')),
                  w('n.project_id', '=', w.ref('d.project_id')),
                  w('n.created_at', '>', w.ref('d.created_at')),
                ]),
              ]),
            ),
        ),
      ),
    )
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('plan_draft_queue_dismissals as x')
            .select('x.draft_id')
            .whereRef('x.tenant_id', '=', 'd.tenant_id')
            .whereRef('x.draft_id', '=', 'd.id')
            .whereRef('x.draft_version', '=', 'd.version')
            .where('x.user_id', '=', userId),
        ),
      ),
    )
    .$if(opts.draftId !== undefined, (q) => q.where('d.id', '=', opts.draftId ?? ''))
    .orderBy('d.created_at')
    .orderBy('d.id')
    .execute();
  const out: PlanFailed[] = [];
  for (const d of rows) {
    const creatorActs = creatorMayApply({ role: d.creator_role, state: d.creator_state });
    if (creatorActs ? d.created_by !== userId : callerRole !== 'owner' && callerRole !== 'admin')
      continue;
    const routing = creatorActs
      ? ''
      : ' The person who drafted it can no longer plan here, so it falls to admins and owners.';
    out.push({
      draftId: d.id,
      draftVersion: d.version,
      companyId: d.company_id,
      projectId: d.project_id,
      objectiveId: d.objective_id,
      title: `Task plan for ${d.objective_title}`,
      detail: `${d.planner_name} could not generate the plan for ${d.project_name}: ${clip(d.failure_reason ?? 'no reason was recorded.', 400)} Generate it again, or dismiss this item.${routing}`,
      creator: creatorActs,
      // A failed draft is final: its last update is the failure.
      since: d.updated_at,
    });
  }
  return out;
}
