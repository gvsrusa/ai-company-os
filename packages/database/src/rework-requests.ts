import { sql, type Transaction } from 'kysely';
import type { DB } from './schema.js';

/**
 * Requested rework (ADR-0112) and failed handoffs (ADR-0056), read from the records on every
 * call. Shared by the API's work queue and push sender and by the worker's push planner
 * (ADR-0117), so who receives a rework is decided by one calculation everywhere. The role
 * check (`run.start`) is the caller's policy, passed in: this package does not depend on authz.
 */

type Trx = Transaction<DB>;

/** Whether a role may start runs (`run.start`), from the caller's policy. */
export type MayStartRuns = (role: string) => boolean;

/** Why the person a requested rework would go to cannot start its run (ADR-0112). */
export type ReworkStrandedReason =
  'not_a_member' | 'suspended' | 'invited' | 'role_cannot_start_runs';

/** Null when the membership may start the replacement run (`run.start`), otherwise why not. */
function cannotStart(
  m: { role: string; state: string } | undefined,
  mayStartRuns: MayStartRuns,
): ReworkStrandedReason | null {
  if (!m || m.role === 'service') return 'not_a_member';
  if (m.state === 'suspended') return 'suspended';
  if (m.state !== 'active') return 'invited';
  return mayStartRuns(m.role) ? null : 'role_cannot_start_runs';
}

/**
 * Tasks whose latest run intent failed and nothing replaced it: the work queue's failed handoffs
 * (ADR-0056). A rework item for such a task would ask for the same start twice, so the handoff
 * stands for it (ADR-0112). RLS applies.
 */
export function failedHandoffs(trx: Trx, opts: { taskId?: string } = {}) {
  let q = trx
    .selectFrom('tasks as t')
    .innerJoin(
      (eb) =>
        eb
          .selectFrom('task_run_intents')
          .distinctOn('task_id')
          .select([
            'task_id',
            'id',
            'agent_id',
            'created_by',
            'created_at',
            'state',
            'run_id',
            'failed_at',
            'failure_reason',
          ])
          .orderBy('task_id')
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .as('i'),
      (join) => join.onRef('i.task_id', '=', 't.id'),
    )
    .innerJoin('agents as a', 'a.id', 'i.agent_id')
    .leftJoin('memberships as m', 'm.user_id', 'i.created_by')
    .select([
      't.id',
      't.company_id',
      't.project_id',
      't.title',
      'i.created_by',
      'i.failed_at',
      'i.failure_reason',
      'a.name as agent_name',
      'm.role as author_role',
      'm.state as author_state',
    ])
    .where('i.state', '=', 'failed')
    .where('t.state', 'not in', ['accepted', 'cancelled'])
    // Any run since the authorization other than the intent's own (a dispatch refusal
    // leaves that one behind) means someone already acted on the handoff.
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('agent_runs as r')
            .select('r.id')
            .whereRef('r.task_id', '=', 't.id')
            .whereRef('r.created_at', '>', 'i.created_at')
            .where(sql<boolean>`r.id IS DISTINCT FROM i.run_id`),
        ),
      ),
    );
  if (opts.taskId) q = q.where('t.id', '=', opts.taskId);
  return q.execute();
}

export interface ReworkRequest {
  taskId: string;
  companyId: string;
  projectId: string;
  title: string;
  transitionId: string;
  reviewerUserId: string;
  note: string;
  createdAt: Date;
  reviewedRunId: string | null;
  agentId: string | null;
  evidence: { id: string; evidenceType: string; origin: string; observedAt: Date | null }[];
  continueFrom: { pullRequestId: string; number: number; headSha: string } | null;
  /** The latest replacement run for this feedback was refused at dispatch: its reason. */
  dispatchRefused: string | null;
  /** Who starts the replacement run (ADR-0112). */
  responsible: string;
  as: 'run_initiator' | 'task_creator';
  /** Null: `responsible` acts. Otherwise why it fell to owners and admins. */
  stranded: ReworkStrandedReason | null;
  /** The reviewed run's initiator, when it fell past them to the task's creator, and why. */
  passedOver: { userId: string; reason: ReworkStrandedReason } | null;
}

/**
 * Requested rework waiting for its replacement run (ADR-0112), read from the records on every
 * call. A request is a Ready task's latest in review → ready transition, while:
 *
 * - no run was queued on that feedback (`agent_runs.feedback_transition_id`), except runs the
 *   dispatch refused (outcome `dispatch_failed`: the run never started and the task went back to
 *   Ready, so the request stands again, saying why);
 * - the task has no actionable failed handoff (the handoff item asks for the same start).
 *
 * The task leaving Ready (a start, cancellation, blocking) or a newer rework replaces it. It goes
 * to the reviewed run's human initiator, else the task's creator, while they are an active member
 * whose role holds `run.start`; otherwise to owners and admins. An ordinary Ready task (never sent
 * back, or whose rework already has its run) is never one. RLS applies.
 */
export async function reworkRequests(
  trx: Trx,
  opts: { taskId?: string; mayStartRuns: MayStartRuns },
): Promise<ReworkRequest[]> {
  let q = trx
    .selectFrom('task_transitions as x')
    .innerJoin('tasks as t', 't.id', 'x.task_id')
    .leftJoin('agent_runs as rr', 'rr.id', 'x.reviewed_run_id')
    .distinctOn('x.task_id')
    .select([
      't.id',
      't.company_id',
      't.project_id',
      't.title',
      't.created_by',
      'x.id as transition_id',
      'x.actor_id',
      'x.reason',
      'x.created_at',
      'x.reviewed_run_id',
      'rr.initiated_by',
      'rr.agent_id',
    ])
    .where('t.state', '=', 'ready')
    .where('x.from_state', '=', 'in_review')
    .where('x.to_state', '=', 'ready');
  if (opts.taskId) q = q.where('t.id', '=', opts.taskId);
  const latest = await q
    .orderBy('x.task_id')
    .orderBy('x.created_at', 'desc')
    .orderBy('x.id', 'desc')
    .execute();
  if (!latest.length) return [];
  const transitionIds = latest.map((r) => r.transition_id);
  const runs = await trx
    .selectFrom('agent_runs')
    .select(['feedback_transition_id', 'outcome', 'failure_reason', 'created_at', 'id'])
    .where('feedback_transition_id', 'in', transitionIds)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
  const handoffs = new Set(
    (await (opts.taskId ? failedHandoffs(trx, { taskId: opts.taskId }) : failedHandoffs(trx))).map(
      (h) => h.id,
    ),
  );
  const open = latest.filter((r) => {
    if (handoffs.has(r.id)) return false;
    const mine = runs.filter((x) => x.feedback_transition_id === r.transition_id);
    return mine.every((x) => x.outcome === 'dispatch_failed');
  });
  if (!open.length) return [];
  const ids = open.map((r) => r.transition_id);
  const [evidence, continuations, members] = await Promise.all([
    trx
      .selectFrom('task_transition_evidence')
      .select(['transition_id', 'evidence_id', 'evidence_type', 'origin', 'observed_at'])
      .where('transition_id', 'in', ids)
      .orderBy('created_at')
      .orderBy('evidence_id')
      .execute(),
    trx
      .selectFrom('rework_continuations')
      .select(['transition_id', 'pull_request_id', 'pr_number', 'head_sha'])
      .where('transition_id', 'in', ids)
      .execute(),
    trx
      .selectFrom('memberships')
      .select(['user_id', 'role', 'state'])
      .where('user_id', 'in', [
        ...new Set(
          open.flatMap((r) => [r.created_by, ...(r.initiated_by ? [r.initiated_by] : [])]),
        ),
      ])
      .execute(),
  ]);
  const m = new Map(members.map((x) => [x.user_id, x]));
  return open.map((r) => {
    const initiator = r.reviewed_run_id && r.initiated_by ? r.initiated_by : null;
    const initiatorWhy = initiator ? cannotStart(m.get(initiator), opts.mayStartRuns) : null;
    const creatorWhy = cannotStart(m.get(r.created_by), opts.mayStartRuns);
    const refused = runs.find((x) => x.feedback_transition_id === r.transition_id);
    const route =
      initiator && !initiatorWhy
        ? { responsible: initiator, as: 'run_initiator' as const, stranded: null, passedOver: null }
        : !creatorWhy
          ? {
              responsible: r.created_by,
              as: 'task_creator' as const,
              stranded: null,
              passedOver:
                initiator && initiatorWhy ? { userId: initiator, reason: initiatorWhy } : null,
            }
          : initiator && initiatorWhy
            ? {
                responsible: initiator,
                as: 'run_initiator' as const,
                stranded: initiatorWhy,
                passedOver: null,
              }
            : {
                responsible: r.created_by,
                as: 'task_creator' as const,
                stranded: creatorWhy,
                passedOver: null,
              };
    return {
      taskId: r.id,
      companyId: r.company_id,
      projectId: r.project_id,
      title: r.title,
      transitionId: r.transition_id,
      reviewerUserId: r.actor_id,
      note: r.reason,
      createdAt: r.created_at,
      reviewedRunId: r.reviewed_run_id,
      agentId: r.agent_id ?? null,
      evidence: evidence
        .filter((e) => e.transition_id === r.transition_id)
        .map((e) => ({
          id: e.evidence_id,
          evidenceType: e.evidence_type,
          origin: e.origin,
          observedAt: e.observed_at,
        })),
      continueFrom: (() => {
        const c = continuations.find((x) => x.transition_id === r.transition_id);
        return c
          ? { pullRequestId: c.pull_request_id, number: c.pr_number, headSha: c.head_sha }
          : null;
      })(),
      dispatchRefused: refused ? (refused.failure_reason ?? 'the dispatch was refused') : null,
      ...route,
    };
  });
}

/** A rework's push episode (ADR-0117): its transition, the item's identity. */
export const reworkEpisode = (transitionId: string) => `rework:${transitionId}`;

const REWORK_EPISODE = /^rework:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
/** The rework transition a delivery's episode names, or null for any other episode. */
export function reworkTransitionOf(episode: string): string | null {
  return REWORK_EPISODE.exec(episode)?.[1] ?? null;
}

/**
 * Everyone who receives a request (ADR-0112, the same rule as the API's `receivesRework`): its
 * responsible person, or, when it is stranded, every active owner and admin whose role may start
 * runs. Used to plan a rework push for those people only (ADR-0117); the sender re-checks each
 * one through the work queue at send time. RLS applies.
 */
export async function reworkRecipients(
  trx: Trx,
  r: Pick<ReworkRequest, 'responsible' | 'stranded'>,
  mayStartRuns: MayStartRuns,
): Promise<string[]> {
  if (r.stranded === null) return [r.responsible];
  const managers = await trx
    .selectFrom('memberships')
    .select(['user_id', 'role'])
    .where('state', '=', 'active')
    .where('role', 'in', ['owner', 'admin'])
    .execute();
  return managers.filter((m) => mayStartRuns(m.role)).map((m) => m.user_id);
}
