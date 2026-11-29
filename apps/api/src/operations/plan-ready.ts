import { sql, type Transaction } from 'kysely';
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

/** ADR-0139: the latest review assignment of a draft, with its assignee's membership. */
export interface ReviewAssignmentRow {
  id: string;
  draft_id: string;
  draft_version: number;
  revision: number;
  assignee_id: string;
  previous_assignee_id: string | null;
  assigned_by: string;
  created_at: Date;
  assignee_role: string | null;
  assignee_state: string | null;
}

/**
 * ADR-0139: the latest review assignment of each draft (highest revision), read under the
 * caller's RLS. A draft never handed off has none.
 */
export async function latestReviewAssignments(
  trx: Transaction<Schema>,
  draftIds: readonly string[],
): Promise<Map<string, ReviewAssignmentRow>> {
  if (!draftIds.length) return new Map();
  const rows = await trx
    .selectFrom('plan_review_assignments as a')
    .leftJoin('memberships as m', (j) =>
      j.onRef('m.tenant_id', '=', 'a.tenant_id').onRef('m.user_id', '=', 'a.assignee_id'),
    )
    .select([
      'a.id',
      'a.draft_id',
      'a.draft_version',
      'a.revision',
      'a.assignee_id',
      'a.previous_assignee_id',
      'a.assigned_by',
      'a.created_at',
      'm.role as assignee_role',
      'm.state as assignee_state',
    ])
    .distinctOn('a.draft_id')
    .where('a.draft_id', 'in', [...draftIds])
    .orderBy('a.draft_id')
    .orderBy('a.revision', 'desc')
    .execute();
  return new Map(rows.map((r) => [r.draft_id, r]));
}

/**
 * ADR-0139: who a ready plan's queue item waits for. The latest handoff names a teammate, who
 * holds it while they may apply plans; with no handoff its creator does (ADR-0095). When that
 * person cannot (suspended, gone, a role without `task.write`) it falls to owners and admins.
 */
export type ReviewRoute =
  | { routing: 'creator' | 'assignee'; userId: string; fallback: null }
  | { routing: 'fallback'; userId: null; fallback: 'creator_ineligible' | 'assignee_ineligible' };
export function reviewRoute(
  draft: { created_by: string },
  creator: { role: string | null; state: string | null },
  assignment: Pick<ReviewAssignmentRow, 'assignee_id' | 'assignee_role' | 'assignee_state'> | null,
): ReviewRoute {
  if (assignment)
    return creatorMayApply({ role: assignment.assignee_role, state: assignment.assignee_state })
      ? { routing: 'assignee', userId: assignment.assignee_id, fallback: null }
      : { routing: 'fallback', userId: null, fallback: 'assignee_ineligible' };
  return creatorMayApply(creator)
    ? { routing: 'creator', userId: draft.created_by, fallback: null }
    : { routing: 'fallback', userId: null, fallback: 'creator_ineligible' };
}
const routedTo = (r: ReviewRoute, userId: string, callerRole: Role) =>
  r.userId !== null ? r.userId === userId : callerRole === 'owner' || callerRole === 'admin';

/**
 * ADR-0139: whether a `plan_ready` delivery's episode is still current. The generation's own
 * episode (`plan:<draft>:<run>`) holds only until the plan is first handed off; a handoff's
 * (`plan:<draft>:<run>:review:<assignment>`) only while that handoff is the latest. So a pending
 * push for the former recipient is never sent after a handoff, and a handoff back is new.
 */
export async function planReadyEpisodeCurrent(
  trx: Transaction<Schema>,
  draftId: string,
  episode: string,
): Promise<boolean> {
  const p = await trx
    .selectFrom('plan_drafts')
    .select(['id', 'status', 'planning_run_id'])
    .where('id', '=', draftId)
    .executeTakeFirst();
  if (p?.status !== 'ready') return false;
  const a = (await latestReviewAssignments(trx, [p.id])).get(p.id);
  return episode === planReadyEpisode(p, a ?? null);
}

/** The episode of a ready plan's queue item now: its generation, then each handoff. */
export const planReadyEpisode = (
  d: { id: string; planning_run_id: string },
  a: { id: string } | null,
) => `plan:${d.id}:${d.planning_run_id}${a ? `:review:${a.id}` : ''}`;

export interface PlanReady {
  draftId: string;
  draftVersion: number;
  companyId: string;
  projectId: string;
  objectiveId: string;
  title: string;
  detail: string;
  /**
   * True: routed to the caller personally (its creator, or ADR-0139 the teammate it was handed
   * to); false: to the caller as an owner/admin.
   */
  creator: boolean;
  /** ADR-0139: the current review assignment revision (0: never handed off). */
  assignmentRevision: number;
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
    // ADR-0139: a dismissal hides the item only in the assignment episode it was made in.
    .where(
      sql<boolean>`NOT EXISTS (SELECT 1 FROM plan_draft_queue_dismissals x
        WHERE x.tenant_id = d.tenant_id AND x.draft_id = d.id AND x.draft_version = d.version
          AND x.user_id = ${userId}
          AND x.assignment_revision = coalesce((SELECT max(a.revision) FROM plan_review_assignments a
                                                WHERE a.tenant_id = d.tenant_id AND a.draft_id = d.id), 0))`,
    )
    .$if(opts.draftId !== undefined, (q) => q.where('d.id', '=', opts.draftId ?? ''))
    .orderBy('d.created_at')
    .orderBy('d.id')
    .execute();
  const assignments = await latestReviewAssignments(
    trx,
    rows.map((d) => d.id),
  );
  const names = await memberNames(
    trx,
    [...assignments.values()].map((a) => a.assigned_by),
  );
  const out: PlanReady[] = [];
  for (const d of rows) {
    const a = assignments.get(d.id) ?? null;
    const route = reviewRoute(d, { role: d.creator_role, state: d.creator_state }, a);
    if (!routedTo(route, userId, callerRole)) continue;
    const creatorActs = route.routing !== 'fallback';
    const n = Number(d.selected ?? 0);
    const tasks = `${n} ${n === 1 ? 'task' : 'tasks'}`;
    const detail =
      d.objective_now !== d.objective_version
        ? `The objective changed since this plan was drafted (v${d.objective_version}, now v${d.objective_now}). It can no longer be applied; draft a new plan from the current objective, or dismiss this item.`
        : d.project_objective !== d.objective_id
          ? `${d.project_name} is no longer linked to this objective, so this plan cannot be applied. Dismiss it, or draft a plan for a linked project.`
          : `${d.planner_name} proposed a plan for ${d.project_name} with ${tasks} included. Review it, then apply it to create them as proposed tasks; nothing starts until you do.`;
    const routing =
      route.routing === 'assignee' && a
        ? ` ${a.assigned_by === userId ? 'You' : (names.get(a.assigned_by) ?? 'A teammate')} handed its review to you.`
        : route.fallback === 'assignee_ineligible'
          ? ' The teammate it was handed to can no longer apply plans here, so it falls to admins and owners.'
          : route.fallback === 'creator_ineligible'
            ? ' The person who drafted it can no longer apply plans here, so it falls to admins and owners.'
            : '';
    out.push({
      draftId: d.id,
      draftVersion: d.version,
      companyId: d.company_id,
      projectId: d.project_id,
      objectiveId: d.objective_id,
      title: `Task plan for ${d.objective_title}`,
      detail: detail + routing,
      creator: creatorActs,
      assignmentRevision: a?.revision ?? 0,
      // A handoff makes the item new for its recipient.
      since: a?.created_at ?? d.generated_at ?? d.updated_at,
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
  draft: { id: string; tenant_id: string; created_by: string; status?: string },
  userId: string,
  callerRole: Role,
): Promise<boolean> {
  if (!can(callerRole, 'task.write')) return false;
  return routedTo(await currentReviewRoute(trx, draft), userId, callerRole);
}

/** ADR-0139: the route of one draft now (a failed draft is never handed off). */
export async function currentReviewRoute(
  trx: Transaction<Schema>,
  draft: { id: string; tenant_id: string; created_by: string },
): Promise<ReviewRoute & { assignment: ReviewAssignmentRow | null }> {
  const m = await trx
    .selectFrom('memberships')
    .select(['role', 'state'])
    .where('tenant_id', '=', draft.tenant_id)
    .where('user_id', '=', draft.created_by)
    .executeTakeFirst();
  const a = (await latestReviewAssignments(trx, [draft.id])).get(draft.id) ?? null;
  return {
    ...reviewRoute(draft, { role: m?.role ?? null, state: m?.state ?? null }, a),
    assignment: a,
  };
}

/** Display names of tenant members (auth.tenant_members), by user id. */
export async function memberNames(
  trx: Transaction<Schema>,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const want = [...new Set(ids)];
  if (!want.length) return new Map();
  const r = await sql<{ user_id: string; display_name: string }>`
    SELECT user_id, display_name FROM auth.tenant_members() WHERE user_id = ANY(${want}::uuid[])`.execute(
    trx,
  );
  return new Map(r.rows.map((x) => [x.user_id, x.display_name]));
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
