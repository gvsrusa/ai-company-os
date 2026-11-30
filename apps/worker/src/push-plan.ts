import { sql, type Transaction } from 'kysely';
import { can } from '@aicos/authz';
import { isRole, type TaskState } from '@aicos/domain';
import {
  currentReviewHandoff,
  knowledgeReopenedEpisode,
  migrationReadiness,
  openQuestion,
  openQuestions,
  outcomeUnknownEpisode,
  persistentUnknownOutcome,
  questionEpisode,
  questionStranded,
  REVIEWER_CHANGED_EVENT,
  reworkEpisode,
  reworkRecipients,
  reworkRequests,
  RUN_OUTCOME_UNKNOWN_PERSISTED,
  stagingInvalidationEpisode,
  strandedCause,
  strandedEpisode,
  undecidedCorrections,
  type DB,
  type OpenQuestion,
  type PushKind,
} from '@aicos/database';

type Trx = Transaction<DB>;

/** The outbox event fields the planner reads. */
export interface PlannedEvent {
  id: string;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string;
  company_id: string | null;
  created_at: Date;
  payload: unknown;
}

interface Candidate {
  kind: PushKind;
  recordType:
    | 'task'
    | 'change_proposal'
    | 'access_grant'
    | 'capability_request'
    | 'approval_request'
    | 'deployment'
    | 'consumer_migration'
    | 'plan_draft'
    | 'agent_run'
    | 'tracker_conflict'
    | 'review_question'
    | 'knowledge_item';
  recordId: string;
  companyId: string;
  /** The queue item's episode: the same item becoming actionable again is a new episode. */
  episode: string;
  /**
   * Planned only for these people's subscriptions: a review handoff's incoming reviewer, or a
   * requested rework's recipients (ADR-0117). Absent: every opted-in subscription.
   */
  userIds?: string[];
}

/** The event a newly stored tracker conflict announces (apps/api trackers.service). */
export const TRACKER_CONFLICT_DETECTED = 'TrackerConflictDetected';
/** The events a review question asked and answered record (apps/api review-questions.service). */
export const REVIEW_QUESTION_ASKED = 'TaskReviewQuestionAsked';
export const REVIEW_QUESTION_ANSWERED = 'TaskReviewQuestionAnswered';
/** ADR-0183: the event a review question returned to its reviewer records (ADR-0178). */
export const REVIEW_QUESTION_RETURNED = 'TaskReviewQuestionReturned';
/**
 * ADR-0186: the events every knowledge correction records (apps/api knowledge.service and
 * knowledge-ingest.service): a person's new version, a person's invalidation, and a published
 * interface version superseding the facts about earlier ones (`KnowledgeItemCreated` with a
 * non-empty `supersedes`).
 */
export const KNOWLEDGE_CORRECTION_EVENTS = new Set([
  'KnowledgeItemSuperseded',
  'KnowledgeItemInvalidated',
  'KnowledgeItemCreated',
]);

/** Events after which a work-queue item may have become actionable (ADR-0058). */
export const PUSH_EVENT_TYPES = new Set([
  'ApprovalRequested',
  'ChangeProposed',
  'AccessGrantChanged',
  'CapabilityRequested',
  'CapabilityRequestChanged',
  'TaskTransitioned',
  'AgentRunFinished',
  'TaskRunIntentFailed',
  // A production deployment's post-release check may have become due (ADR-0072).
  'DeploymentSucceeded',
  'DeploymentVerificationLinked',
  'DeploymentVerificationLinkWithdrawn',
  // A post-release check recorded as failed needs a recovery action (ADR-0076).
  'DeploymentVerificationRecorded',
  // A staging deployment stopped being live evidence for the live release (ADR-0096).
  'DeploymentFailed',
  'DeploymentRolledBack',
  // A delegated plan finished generating and waits for a decision (ADR-0101).
  'PlanDraftReady',
  // A plan's generation failed: worker, dispatch or reconciliation (ADR-0103).
  'PlanDraftFailed',
  // A ready plan's review was handed to a teammate: tell its new recipient (ADR-0139).
  'PlanReviewHandedOff',
  // A suspension handed the person's open failed or blocked tasks to owners and admins (ADR-0104),
  // and the ready plans they held (ADR-0145).
  'MemberSuspended',
  // An open review changed hands: tell the incoming reviewer (ADR-0109).
  REVIEWER_CHANGED_EVENT,
  // A provider question was handed to a teammate: tell its new holder (ADR-0125).
  'CapabilityQuestionAssigned',
  // A live run's outcome stayed unknown for a second consecutive check: tell owners (ADR-0134).
  RUN_OUTCOME_UNKNOWN_PERSISTED,
  // A GitHub Issues sync conflict was recorded: tell owners and admins who may resolve it (ADR-0163).
  TRACKER_CONFLICT_DETECTED,
  // A review question was asked of a teammate, or answered for its reviewer (ADR-0168).
  REVIEW_QUESTION_ASKED,
  REVIEW_QUESTION_ANSWERED,
  // A teammate returned a review question: the decision is its reviewer's again (ADR-0183).
  REVIEW_QUESTION_RETURNED,
  // A knowledge correction may have reopened accepted work for its reviewers (ADR-0186).
  ...KNOWLEDGE_CORRECTION_EVENTS,
]);
const DEPLOYMENT_EVENTS = new Set([
  'DeploymentSucceeded',
  'DeploymentVerificationLinked',
  'DeploymentVerificationLinkWithdrawn',
  'DeploymentVerificationRecorded',
]);
/** Events after which a live release's bound staging evidence may have stopped holding. */
const STAGING_EVENTS = new Set([
  'DeploymentSucceeded',
  'DeploymentFailed',
  'DeploymentRolledBack',
  'DeploymentVerificationLinkWithdrawn',
  'DeploymentVerificationRecorded',
]);

const TASK_KIND: Partial<Record<string, PushKind>> = {
  in_review: 'task_review',
  failed: 'failed_run',
  blocked: 'blocked_task',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function uuidOf(
  payload: unknown,
  key: 'taskId' | 'intentId' | 'id' | 'suspensionId' | 'episode' | 'conflictId' | 'knowledgeItemId',
): string | null {
  const id =
    payload && typeof payload === 'object' ? (payload as Record<string, unknown>)[key] : undefined;
  return typeof id === 'string' && UUID.test(id) ? id : null;
}
const taskIdOf = (payload: unknown) => uuidOf(payload, 'taskId');

/**
 * A failed run intent (ADR-0056) is a `failed_handoff` queue item, delivered under the
 * `failed_run` opt-in (PushKind has no kind of its own). The intent is the episode, so a replayed
 * event plans nothing new. Planned only while that intent is still the task's latest and the task
 * is open; whether nothing has started since is the queue's call at send time.
 */
async function handoffCandidate(trx: Trx, ev: PlannedEvent): Promise<Candidate | null> {
  const intentId = uuidOf(ev.payload, 'intentId');
  if (!intentId) return null;
  const i = await trx
    .selectFrom('task_run_intents as i')
    .innerJoin('tasks as t', 't.id', 'i.task_id')
    .select(['i.id', 'i.task_id', 'i.state', 't.company_id', 't.state as task_state'])
    .where('i.id', '=', intentId)
    .executeTakeFirst();
  if (!i || i.state !== 'failed' || i.task_state === 'accepted' || i.task_state === 'cancelled')
    return null;
  const latest = await trx
    .selectFrom('task_run_intents')
    .select('id')
    .where('task_id', '=', i.task_id)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (latest?.id !== i.id) return null;
  return {
    kind: 'failed_run',
    recordType: 'task',
    recordId: i.task_id,
    companyId: i.company_id,
    episode: `run_intent:${i.id}`,
  };
}

/**
 * A `verification_due` item (ADR-0072) for a succeeded production deployment, with the same
 * episode the API's verification service names (`verificationFollowUp`):
 *
 * - no check recorded and an active remediation link → `verification:<id>:unchecked`, planned
 *   when the deployment goes live or a link is added;
 * - the deciding check (latest uncorrected observation) cites evidence of a change record whose
 *   link to this deployment is withdrawn → `verification:<id>:check:<check id>`, planned on a
 *   withdrawal. Several withdrawals invalidating the same check are one episode;
 * - the deciding check failed (ADR-0076) → `verification:<id>:failed:<check id>`, planned when a
 *   check is recorded. A replayed event is the same episode; a correction is its own check, so a
 *   correction that fails again is a new episode, and one that verifies plans nothing.
 *
 * Whether the deployment is still the live one, who is on call and whether the item is in the
 * subscriber's queue are decided by the API at send time.
 */
async function verificationCandidate(trx: Trx, ev: PlannedEvent): Promise<Candidate | null> {
  if (ev.aggregate_type !== 'deployment' || !UUID.test(ev.aggregate_id)) return null;
  const d = await trx
    .selectFrom('deployments')
    .select(['id', 'company_id', 'environment', 'status'])
    .where('id', '=', ev.aggregate_id)
    .executeTakeFirst();
  if (!d || d.environment !== 'production' || d.status !== 'succeeded') return null;
  const deciding = await trx
    .selectFrom('deployment_verifications as v')
    .select(['v.id', 'v.outcome'])
    .where('v.deployment_id', '=', d.id)
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('deployment_verifications as c')
            .select('c.id')
            .whereRef('c.tenant_id', '=', 'v.tenant_id')
            .whereRef('c.corrects_id', '=', 'v.id'),
        ),
      ),
    )
    .orderBy('v.observed_at', 'desc')
    .orderBy('v.created_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  const base = { kind: 'verification_due' as const, recordType: 'deployment' as const };
  if (!deciding) {
    if (ev.event_type === 'DeploymentVerificationLinkWithdrawn') return null;
    const active = await trx
      .selectFrom('deployment_verification_links as l')
      .select('l.id')
      .where('l.deployment_id', '=', d.id)
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('deployment_verification_link_withdrawals as w')
              .select('w.link_id')
              .whereRef('w.tenant_id', '=', 'l.tenant_id')
              .whereRef('w.link_id', '=', 'l.id'),
          ),
        ),
      )
      .limit(1)
      .executeTakeFirst();
    if (!active) return null;
    return {
      ...base,
      recordId: d.id,
      companyId: d.company_id,
      episode: `verification:${d.id}:unchecked`,
    };
  }
  // A newly recorded check can cite no withdrawn link (the API and the database refuse it), so a
  // failed deciding check right after a recording decides the deployment as failed.
  if (ev.event_type === 'DeploymentVerificationRecorded')
    return deciding.outcome === 'failed'
      ? {
          ...base,
          recordId: d.id,
          companyId: d.company_id,
          episode: `verification:${d.id}:failed:${deciding.id}`,
        }
      : null;
  if (ev.event_type !== 'DeploymentVerificationLinkWithdrawn') return null;
  const invalidated = await trx
    .selectFrom('deployment_verification_evidence as ev')
    .innerJoin('evidence_records as r', (j) =>
      j.onRef('r.tenant_id', '=', 'ev.tenant_id').onRef('r.id', '=', 'ev.evidence_id'),
    )
    .innerJoin('deployment_verification_links as l', (j) =>
      j.onRef('l.tenant_id', '=', 'ev.tenant_id').onRef('l.change_record_id', '=', 'r.subject_id'),
    )
    .innerJoin('deployment_verification_link_withdrawals as w', (j) =>
      j.onRef('w.tenant_id', '=', 'l.tenant_id').onRef('w.link_id', '=', 'l.id'),
    )
    .select('ev.verification_id')
    .where('ev.verification_id', '=', deciding.id)
    .where('r.subject_type', '=', 'change_record')
    .where('l.deployment_id', '=', d.id)
    .limit(1)
    .executeTakeFirst();
  if (!invalidated) return null;
  return {
    ...base,
    recordId: d.id,
    companyId: d.company_id,
    episode: `verification:${d.id}:check:${deciding.id}`,
  };
}

/**
 * `staging_invalidated` items (ADR-0089, ADR-0096) an event on a deployment may have opened: the
 * live production release of an application (its latest succeeded production deployment) that
 * is the event's deployment or is bound to it as staging evidence, while its current staging
 * invalidation is unaddressed. The invalidation key is the episode (the same decision the work
 * queue shows), so a replayed event or another event about the same invalidation plans nothing
 * new, and a later invalidation is a new episode. Routing (on call, else admins and owners) and
 * whether the release is still live are decided by the API at send time.
 */
async function stagingCandidates(trx: Trx, ev: PlannedEvent): Promise<Candidate[]> {
  if (ev.aggregate_type !== 'deployment' || !UUID.test(ev.aggregate_id)) return [];
  const bound = await trx
    .selectFrom('deployments')
    .selectAll()
    .where('environment', '=', 'production')
    .where('status', '=', 'succeeded')
    .where((w) =>
      w.or([w('id', '=', ev.aggregate_id), w('staging_deployment_id', '=', ev.aggregate_id)]),
    )
    .execute();
  const out: Candidate[] = [];
  for (const d of bound) {
    const live = await trx
      .selectFrom('deployments')
      .select('id')
      .where('application_id', '=', d.application_id)
      .where('environment', '=', 'production')
      .where('status', '=', 'succeeded')
      .orderBy(sql`finished_at DESC NULLS LAST`)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (live?.id !== d.id) continue;
    const episode = await stagingInvalidationEpisode(trx, d);
    if (episode)
      out.push({
        kind: 'staging_invalidated',
        recordType: 'deployment',
        recordId: d.id,
        companyId: d.company_id,
        episode,
      });
  }
  return out;
}

/**
 * `migration_ready` items (ADR-0086, ADR-0096) a task transition may have opened: the open
 * consumer migrations whose migration task this is, once it was accepted or cancelled. The
 * task's transition into that state is the readiness episode. Whether the item is in the
 * subscriber's queue (catalog.write; a cancelled one only while removal is possible) is the
 * API's call at send time.
 */
async function migrationCandidates(trx: Trx, ev: PlannedEvent): Promise<Candidate[]> {
  if (ev.event_type !== 'TaskTransitioned') return [];
  const taskId = ev.aggregate_type === 'task' ? ev.aggregate_id : taskIdOf(ev.payload);
  if (!taskId || !UUID.test(taskId)) return [];
  const open = await trx
    .selectFrom('consumer_migrations')
    .select('id')
    .where('migration_task_id', '=', taskId)
    .where('status', 'in', ['pending', 'in_progress'])
    .execute();
  const out: Candidate[] = [];
  for (const m of open) {
    const r = await migrationReadiness(trx, m.id);
    if (r)
      out.push({
        kind: 'migration_ready',
        recordType: 'consumer_migration',
        recordId: m.id,
        companyId: r.companyId,
        episode: r.episode,
      });
  }
  return out;
}

/** The episode of a ready plan: its one generation (the API's push sender names it the same). */
const planEpisode = (d: { id: string; planning_run_id: string }) =>
  `plan:${d.id}:${d.planning_run_id}`;

/**
 * The `plan_ready` item (ADR-0095, ADR-0101) a finished generation opened. The planning run is
 * the episode: one per generation, so a replayed event plans nothing new, and editing the ready
 * draft (a new version, no new event) never announces it again. Planned only while the draft is
 * still ready; whose queue it is in (the creator, else owners and admins), a dismissal of the
 * current version and whether it was applied or cancelled meanwhile are the API's call at send
 * time.
 */
async function planCandidate(trx: Trx, ev: PlannedEvent): Promise<Candidate | null> {
  if (ev.aggregate_type !== 'plan_draft' || !UUID.test(ev.aggregate_id)) return null;
  const d = await trx
    .selectFrom('plan_drafts')
    .select(['id', 'company_id', 'status', 'planning_run_id'])
    .where('id', '=', ev.aggregate_id)
    .executeTakeFirst();
  if (!d || d.status !== 'ready') return null;
  return {
    kind: 'plan_ready',
    recordType: 'plan_draft',
    recordId: d.id,
    companyId: d.company_id,
    episode: planEpisode(d),
  };
}

/**
 * ADR-0139: the `plan_ready` item a handoff gave its recipient. The handoff is the episode
 * (`plan:<draft>:<planning run>:review:<assignment>`, as the API's push sender names it), so a
 * replayed event plans nothing new and a handoff back is a new episode. Planned only while the
 * draft is still ready and the event's handoff is still its latest, for the recipient only;
 * whether they still hold it (eligible, not dismissed in this assignment) is the sender's call.
 */
async function planHandoffCandidate(trx: Trx, ev: PlannedEvent): Promise<Candidate | null> {
  if (ev.aggregate_type !== 'plan_draft' || !UUID.test(ev.aggregate_id)) return null;
  const assignmentId = uuidOf(ev.payload, 'id');
  if (!assignmentId) return null;
  const d = await trx
    .selectFrom('plan_drafts')
    .select(['id', 'company_id', 'status', 'planning_run_id'])
    .where('id', '=', ev.aggregate_id)
    .executeTakeFirst();
  if (!d || d.status !== 'ready') return null;
  const a = await trx
    .selectFrom('plan_review_assignments')
    .select(['id', 'assignee_id'])
    .where('draft_id', '=', d.id)
    .orderBy('revision', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (a?.id !== assignmentId) return null;
  return {
    kind: 'plan_ready',
    recordType: 'plan_draft',
    recordId: d.id,
    companyId: d.company_id,
    episode: `${planEpisode(d)}:review:${a.id}`,
    userIds: [a.assignee_id],
  };
}

/** The task episode a delivery names (`task:<id>:<transition>`), as the API's queue does. */
async function taskEpisode(trx: Trx, t: { id: string; state: TaskState; version: number }) {
  const x = await trx
    .selectFrom('task_transitions')
    .select('id')
    .where('task_id', '=', t.id)
    .where('to_state', '=', t.state)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  return `task:${t.id}:${x ? x.id : `v${t.version}`}`;
}

/**
 * The takeover episode of one transferred follow-up (ADR-0104): the suspension and the task
 * episode (its current failure or blocking transition) it hands over. The API's push sender
 * parses it back (`takeoverOf`); a replayed suspension event names the same episode.
 */
export const takeoverEpisode = (suspensionId: string, taskEpisode: string) =>
  `takeover:${suspensionId}:${taskEpisode}`;

/** The suspension named, while it is the person's and no reinstatement ended it, with their role. */
const openSuspension = (trx: Trx, userId: string, suspensionId: string) =>
  trx
    .selectFrom('membership_suspensions as s')
    .innerJoin('memberships as m', (j) =>
      j.onRef('m.tenant_id', '=', 's.tenant_id').onRef('m.user_id', '=', 's.user_id'),
    )
    .select(['s.id', 'm.role', 'm.state'])
    .where('s.id', '=', suspensionId)
    .where('s.user_id', '=', userId)
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('membership_reinstatements as r')
            .select('r.id')
            .whereRef('r.tenant_id', '=', 's.tenant_id')
            .whereRef('r.suspension_id', '=', 's.id'),
        ),
      ),
    )
    .executeTakeFirst();

/**
 * Follow-ups a committed suspension just handed to owners and admins (ADR-0098, ADR-0104): the
 * failed tasks whose latest run the person started (or, with no run or no initiator, that they
 * created) and the blocked tasks they blocked (or, blocked by an agent or the system, created),
 * the same responsible-person rule as the API's work queue (stranded-work.ts). Planned only while
 * that suspension is still the person's open one and their role holds `task.review`: in a role
 * without it the item already belonged to owners and admins, so nothing changed hands. One
 * `failed_run` or `blocked_task` delivery per opted-in subscription per suspension and task
 * episode; whether the subscriber is an owner or admin, the suspension is still open and the task
 * still in that episode is the sender's call at send time.
 */
async function takeoverCandidates(trx: Trx, ev: PlannedEvent): Promise<Candidate[]> {
  if (ev.event_type !== 'MemberSuspended') return [];
  const userId = uuidOf(ev.payload, 'id');
  const suspensionId = uuidOf(ev.payload, 'suspensionId');
  if (!userId || !suspensionId) return [];
  const open = await openSuspension(trx, userId, suspensionId);
  if (!open || open.state !== 'suspended' || !isRole(open.role) || !can(open.role, 'task.review'))
    return [];
  const failed = await trx
    .selectFrom('tasks as t')
    .leftJoin(
      (eb) =>
        eb
          .selectFrom('agent_runs')
          .distinctOn('task_id')
          .select(['task_id', 'initiated_by'])
          .orderBy('task_id')
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .as('r'),
      (join) => join.onRef('r.task_id', '=', 't.id'),
    )
    .select(['t.id', 't.company_id', 't.state', 't.version'])
    .where('t.state', '=', 'failed')
    .where(sql<boolean>`coalesce(r.initiated_by, t.created_by) = ${userId}::uuid`)
    .execute();
  const blocked = await trx
    .selectFrom('task_transitions as x')
    .innerJoin('tasks as t', 't.id', 'x.task_id')
    .distinctOn('x.task_id')
    .select([
      't.id',
      't.company_id',
      't.state',
      't.version',
      't.created_by',
      'x.actor_type',
      'x.actor_id',
    ])
    .where('t.state', '=', 'blocked')
    .where('x.to_state', '=', 'blocked')
    .orderBy('x.task_id')
    .orderBy('x.created_at', 'desc')
    .orderBy('x.id', 'desc')
    .execute();
  const out: Candidate[] = [];
  for (const t of [
    ...failed.map((f) => ({ ...f, kind: 'failed_run' as const })),
    ...blocked
      .filter((b) => (b.actor_type === 'human' ? b.actor_id : b.created_by) === userId)
      .map((b) => ({ ...b, kind: 'blocked_task' as const })),
  ])
    out.push({
      kind: t.kind,
      recordType: 'task',
      recordId: t.id,
      companyId: t.company_id,
      episode: takeoverEpisode(suspensionId, await taskEpisode(trx, t)),
    });
  return out;
}

/**
 * ADR-0145: ready plans a committed suspension just handed to owners and admins. The holder is
 * the latest review assignment's assignee, or (only for a plan never handed off) its creator, the
 * same rule as the API's queue (plan-ready.ts `reviewRoute`); a creator who handed the plan away
 * holds nothing. Planned only while that suspension is still the person's open one and their role
 * holds `task.write`: in a role without it the plan already fell to owners and admins. One
 * `plan_ready` delivery per opted-in subscription of an active owner or admin (the suspended
 * person excluded) per suspension, draft and review assignment
 * (`takeover:<suspension>:plan:<draft>:<run>[:review:<assignment>]`), so a replayed event plans
 * nothing new. Whether the plan is still ready in that episode and still falls to them, and the
 * suspension still open, is the sender's call at send time.
 */
async function planTakeoverCandidates(trx: Trx, ev: PlannedEvent): Promise<Candidate[]> {
  if (ev.event_type !== 'MemberSuspended') return [];
  const userId = uuidOf(ev.payload, 'id');
  const suspensionId = uuidOf(ev.payload, 'suspensionId');
  if (!userId || !suspensionId) return [];
  const open = await openSuspension(trx, userId, suspensionId);
  if (!open || open.state !== 'suspended' || !isRole(open.role) || !can(open.role, 'task.write'))
    return [];
  const held = await sql<{
    id: string;
    company_id: string;
    planning_run_id: string;
    assignment_id: string | null;
  }>`
    SELECT d.id, d.company_id, d.planning_run_id, a.id AS assignment_id
      FROM plan_drafts d
      LEFT JOIN LATERAL (
        SELECT x.id, x.assignee_id FROM plan_review_assignments x
         WHERE x.tenant_id = d.tenant_id AND x.draft_id = d.id
         ORDER BY x.revision DESC LIMIT 1) a ON true
     WHERE d.status = 'ready' AND coalesce(a.assignee_id, d.created_by) = ${userId}::uuid
     ORDER BY d.created_at, d.id`.execute(trx);
  if (!held.rows.length) return [];
  const managers = await trx
    .selectFrom('memberships')
    .select('user_id')
    .where('tenant_id', '=', sql<string>`auth.current_tenant_id()`)
    .where('role', 'in', ['owner', 'admin'])
    .where('state', '=', 'active')
    .where('user_id', '<>', userId)
    .execute();
  if (!managers.length) return [];
  return held.rows.map((d) => ({
    kind: 'plan_ready' as const,
    recordType: 'plan_draft' as const,
    recordId: d.id,
    companyId: d.company_id,
    episode: takeoverEpisode(
      suspensionId,
      `${planEpisode(d)}${d.assignment_id ? `:review:${d.assignment_id}` : ''}`,
    ),
    userIds: managers.map((m) => m.user_id),
  }));
}

/** The episode of a failed plan: its one generation (the API's push sender names it the same). */
const planFailedEpisode = (d: { id: string; planning_run_id: string }) =>
  `plan_failed:${d.id}:${d.planning_run_id}`;

/**
 * The `plan_failed` item (ADR-0103) a failed generation opened, whichever path failed it (the
 * worker, a refused dispatch, the reconciler): all announce `PlanDraftFailed` and the planning
 * run is the episode, so a replayed event plans nothing new. Planned only while the draft is
 * failed and not already replaced (generated again, or a newer plan for the same objective and
 * project); routing and dismissals are the API's call at send time.
 */
async function planFailedCandidate(trx: Trx, ev: PlannedEvent): Promise<Candidate | null> {
  if (ev.aggregate_type !== 'plan_draft' || !UUID.test(ev.aggregate_id)) return null;
  const d = await trx
    .selectFrom('plan_drafts')
    .select(['id', 'company_id', 'status', 'planning_run_id'])
    .where('id', '=', ev.aggregate_id)
    .executeTakeFirst();
  if (!d || d.status !== 'failed') return null;
  // Compared in SQL: a timestamp read into JS loses its microseconds.
  const newer = await trx
    .selectFrom('plan_drafts as n')
    .innerJoin('plan_drafts as d', (j) => j.onRef('d.tenant_id', '=', 'n.tenant_id'))
    .select('n.id')
    .where('d.id', '=', d.id)
    .where((w) =>
      w.or([
        w('n.retry_of', '=', w.ref('d.id')),
        w.and([
          w('n.objective_id', '=', w.ref('d.objective_id')),
          w('n.project_id', '=', w.ref('d.project_id')),
          w('n.created_at', '>', w.ref('d.created_at')),
        ]),
      ]),
    )
    .limit(1)
    .executeTakeFirst();
  if (newer) return null;
  return {
    kind: 'plan_failed',
    recordType: 'plan_draft',
    recordId: d.id,
    companyId: d.company_id,
    episode: planFailedEpisode(d),
  };
}

/**
 * The `task_review` item (ADR-0109) a reviewer change handed to the incoming reviewer: only
 * while the task is in review, entered before the assignment, and the named reviewer is the one
 * assigned at the task's recorded assignment version. Planned for that reviewer's own
 * subscriptions only; the episode (review entry + assignment version) makes a replayed event
 * plan nothing new. Whether they are still an active member with the item in their queue, still
 * the reviewer at that assignment, and were not already alerted for this review entry is the
 * API's call at send time.
 */
async function reviewHandoffCandidate(trx: Trx, ev: PlannedEvent): Promise<Candidate | null> {
  const taskId = ev.aggregate_type === 'task' ? ev.aggregate_id : null;
  if (!taskId || !UUID.test(taskId)) return null;
  const h = await currentReviewHandoff(trx, taskId);
  if (!h) return null;
  return {
    kind: 'task_review',
    recordType: 'task',
    recordId: taskId,
    companyId: h.companyId,
    episode: h.episode,
    userIds: [h.reviewerUserId],
  };
}

/** The platform's policy for `run.start`, as the API's work queue applies it. */
const mayStartRuns = (role: string) => isRole(role) && can(role, 'run.start');

/**
 * The `rework_requested` item (ADR-0112, ADR-0117) a task's return to Ready may have opened: the
 * task's open requested rework, read with the work queue's own calculation (packages/database
 * rework-requests.ts), so a Ready task never sent back, a rework whose run already started, or one
 * a failed handoff stands for plans nothing. The rework transition is the episode: a replayed
 * event (or a dispatch refusal that reopens the same rework) plans nothing new, and a newer
 * rework is a new episode. Planned only for its recipients (the initiator, else the creator, else
 * owners and admins who may start runs); every one of them is re-checked at send time.
 */
async function reworkCandidate(trx: Trx, taskId: string): Promise<Candidate | null> {
  const [r] = await reworkRequests(trx, { taskId, mayStartRuns });
  if (!r) return null;
  return {
    kind: 'rework_requested',
    recordType: 'task',
    recordId: r.taskId,
    companyId: r.companyId,
    episode: reworkEpisode(r.transitionId),
    userIds: await reworkRecipients(trx, r, mayStartRuns),
  };
}

/** The platform's policy for answering a provider question (`catalog.write`). */
const mayAnswer = (role: string) => isRole(role) && can(role, 'catalog.write');

/**
 * The `capability_question` item (ADR-0117, ADR-0125) a question asked or handed on may have
 * opened: the request's open question, read with the work queue's own calculation (packages/
 * database capability-questions.ts), planned only for the person who holds it while they can
 * answer it (an active member who may write the catalog). The question and its assignment are
 * the episode, so a replayed event plans nothing new, and a handoff is a new episode for the new
 * holder only. Nothing is planned for a stranded holder, and nobody else is ever planned for.
 */
async function questionCandidate(trx: Trx, ev: PlannedEvent): Promise<Candidate | null> {
  if (ev.aggregate_type !== 'capability_request') return null;
  if (
    ev.event_type !== 'CapabilityRequestChanged' &&
    ev.event_type !== 'CapabilityQuestionAssigned'
  )
    return null;
  const q = await openQuestion(trx, ev.aggregate_id);
  if (!q || (await questionStranded(trx, q, mayAnswer)) !== null) return null;
  return {
    kind: 'capability_question',
    recordType: 'capability_request',
    recordId: q.requestId,
    companyId: q.companyId,
    episode: questionEpisode(q),
    userIds: [q.assigneeId],
  };
}

/**
 * ADR-0130: the owners' `capability_question_stranded` item for one open question, when its
 * holder fails the one responsibility check (`questionStranded`, through `strandedCause`). The
 * question, its assignment and the loss of eligibility (the open suspension, or the reason) are
 * the episode, so a replay plans nothing new and a later, separate suspension is a new episode.
 * Delivered under the `capability_question` opt-in, planned for active owners only (the holder
 * excluded); whether each still has the item, in that episode, is the sender's call at send time.
 */
async function strandedCandidate(
  trx: Trx,
  q: OpenQuestion,
  suspensionId?: string,
): Promise<Candidate | null> {
  const cause = await strandedCause(trx, q, mayAnswer);
  // A suspension with no open suspension record names no episode; nothing is planned.
  if (!cause || (cause.reason === 'suspended' && !cause.suspensionId)) return null;
  if (suspensionId !== undefined && cause.suspensionId !== suspensionId) return null;
  const owners = await trx
    .selectFrom('memberships')
    .select('user_id')
    .where('tenant_id', '=', sql<string>`auth.current_tenant_id()`)
    .where('role', '=', 'owner')
    .where('state', '=', 'active')
    .where('user_id', '<>', q.assigneeId)
    .execute();
  if (!owners.length) return null;
  return {
    kind: 'capability_question',
    recordType: 'capability_request',
    recordId: q.requestId,
    companyId: q.companyId,
    episode: strandedEpisode(q, cause),
    userIds: owners.map((o) => o.user_id),
  };
}

/**
 * ADR-0130: questions a change to the request (a question asked of a holder who already cannot
 * answer, a handoff) or a suspension of their holder left stranded.
 */
async function strandedCandidates(trx: Trx, ev: PlannedEvent): Promise<Candidate[]> {
  let questions: OpenQuestion[] = [];
  let suspensionId: string | undefined;
  if (ev.event_type === 'MemberSuspended') {
    const userId = uuidOf(ev.payload, 'id');
    suspensionId = uuidOf(ev.payload, 'suspensionId') ?? undefined;
    if (!userId || !suspensionId) return [];
    questions = await openQuestions(trx, { assigneeId: userId });
  } else if (
    ev.aggregate_type === 'capability_request' &&
    UUID.test(ev.aggregate_id) &&
    (ev.event_type === 'CapabilityRequestChanged' || ev.event_type === 'CapabilityQuestionAssigned')
  ) {
    const q = await openQuestion(trx, ev.aggregate_id);
    questions = q ? [q] : [];
  }
  const out: Candidate[] = [];
  for (const q of questions) {
    const c = await strandedCandidate(trx, q, suspensionId);
    if (c) out.push(c);
  }
  return out;
}

/**
 * ADR-0134: the owners' `run_outcome_unknown` item for a run whose outcome stayed unknown. The
 * reconciler emits the event with the second consecutive unknown observation of one unknown
 * period; planned only while the run is still in that very period (`persistentUnknownOutcome`),
 * so a replay of an earlier period's event plans nothing, and a later period is a new episode.
 * Planned for active owners only; whether each still has the queue item in that period is the
 * sender's call at send time.
 */
async function outcomeUnknownCandidate(trx: Trx, ev: PlannedEvent): Promise<Candidate | null> {
  if (ev.event_type !== RUN_OUTCOME_UNKNOWN_PERSISTED || ev.aggregate_type !== 'agent_run')
    return null;
  const period = uuidOf(ev.payload, 'episode');
  if (!UUID.test(ev.aggregate_id) || !period) return null;
  const p = await persistentUnknownOutcome(trx, ev.aggregate_id);
  if (!p || p.episode !== outcomeUnknownEpisode(period)) return null;
  const owners = await trx
    .selectFrom('memberships')
    .select('user_id')
    .where('tenant_id', '=', sql<string>`auth.current_tenant_id()`)
    .where('role', '=', 'owner')
    .where('state', '=', 'active')
    .execute();
  if (!owners.length) return null;
  return {
    kind: 'run_outcome_unknown',
    recordType: 'agent_run',
    recordId: p.runId,
    companyId: p.companyId,
    episode: p.episode,
    userIds: owners.map((o) => o.user_id),
  };
}

/** The platform's policy for resolving a tracker conflict (`tracker.resolve`). */
const mayResolve = (role: string) => isRole(role) && can(role, 'tracker.resolve');

/**
 * ADR-0163: the `tracker_conflict` item a newly recorded GitHub Issues sync conflict opened
 * (ADR-0158), planned only while that stored conflict is still open, for the active members who
 * may resolve it (owners and admins). The conflict itself is the episode, so a replayed event plans
 * nothing new and a later conflict on the same link is its own episode. Whether each recipient
 * still may resolve it, still wants the kind and the conflict is still open is the sender's call
 * at send, retry and click time. Nothing of the issue text is read here.
 */
async function trackerConflictCandidate(trx: Trx, ev: PlannedEvent): Promise<Candidate | null> {
  if (ev.event_type !== TRACKER_CONFLICT_DETECTED) return null;
  const conflictId = uuidOf(ev.payload, 'conflictId');
  if (!conflictId) return null;
  const c = await trx
    .selectFrom('tracker_conflicts')
    .select(['id', 'company_id', 'status'])
    .where('id', '=', conflictId)
    .executeTakeFirst();
  if (c?.status !== 'open') return null;
  const people = await trx
    .selectFrom('memberships')
    .select(['user_id', 'role'])
    .where('tenant_id', '=', sql<string>`auth.current_tenant_id()`)
    .where('state', '=', 'active')
    .execute();
  const userIds = people.filter((m) => mayResolve(m.role)).map((m) => m.user_id);
  if (!userIds.length) return null;
  return {
    kind: 'tracker_conflict',
    recordType: 'tracker_conflict',
    recordId: c.id,
    companyId: c.company_id,
    episode: `tracker_conflict:${c.id}`,
    userIds,
  };
}

/**
 * ADR-0168: the alert a review question asked or answered stands for: "Question for you" for the
 * teammate asked while the question is open, or "Answer ready" for the reviewer who asked once it
 * is answered; in both cases only while the task is still in the very review it was asked in, with
 * the reviewer who asked. The question and the kind are the episode, so a replayed event plans
 * nothing new. Planned for that one person's subscriptions; their membership, the review, the
 * reviewer, the question's state and the opt-in are the sender's call at send, retry and click
 * time. Neither the question nor the answer text is read here.
 *
 * ADR-0183: "Question returned" for the reviewer who asked, once the teammate returned it, while
 * it is still open and returned (not yet redirected, withdrawn or ended) in that same review with
 * that reviewer. A question is returned at most once, so the question and the kind are the
 * episode of its one return. The teammate's reason is not read here.
 */
async function reviewQuestionCandidate(trx: Trx, ev: PlannedEvent): Promise<Candidate | null> {
  const answered = ev.event_type === REVIEW_QUESTION_ANSWERED;
  const returned = ev.event_type === REVIEW_QUESTION_RETURNED;
  if (!answered && !returned && ev.event_type !== REVIEW_QUESTION_ASKED) return null;
  const id = uuidOf(ev.payload, 'id');
  if (!id) return null;
  const q = await trx
    .selectFrom('task_review_questions as q')
    .innerJoin('tasks as t', (j) =>
      j.onRef('t.tenant_id', '=', 'q.tenant_id').onRef('t.id', '=', 'q.task_id'),
    )
    .select([
      'q.id',
      'q.company_id',
      'q.status',
      'q.assignee_user_id',
      'q.reviewer_user_id',
      'q.review_transition_id',
      sql<boolean>`q.return_reason IS NOT NULL`.as('is_returned'),
      't.state',
      't.reviewer_user_id as task_reviewer',
      sql<string | null>`task_review_transition(q.tenant_id, q.task_id)`.as('current'),
    ])
    .where('q.id', '=', id)
    .executeTakeFirst();
  if (
    !q ||
    q.status !== (answered ? 'answered' : 'open') ||
    // An asked question is planned only before a return; a returned one only after it.
    (!answered && q.is_returned !== returned) ||
    q.state !== 'in_review' ||
    q.task_reviewer !== q.reviewer_user_id ||
    q.current !== q.review_transition_id
  )
    return null;
  const kind = answered ? 'review_answer' : returned ? 'review_returned' : 'review_question';
  return {
    kind,
    recordType: 'review_question',
    recordId: q.id,
    companyId: q.company_id,
    episode: `${kind}:${q.id}`,
    userIds: [answered || returned ? q.reviewer_user_id : q.assignee_user_id],
  };
}

/** The policy for deciding on reopened accepted work (`task.write`, as the work queue routes it). */
const mayDecide = (role: string) => isRole(role) && can(role, 'task.write');

/**
 * ADR-0186: the versions a correction event corrected: the superseded one(s) or the invalidated
 * one. Every version whose successor lineage runs through one of them is affected too (its head
 * moved, or its head was invalidated).
 */
function correctedIds(ev: PlannedEvent): string[] {
  if (ev.event_type === 'KnowledgeItemInvalidated') {
    const id = uuidOf(ev.payload, 'knowledgeItemId');
    return id ? [id] : [];
  }
  const p = ev.payload as { supersedes?: unknown } | null;
  const raw = Array.isArray(p?.supersedes) ? p.supersedes : [p?.supersedes];
  return raw.filter((v): v is string => typeof v === 'string' && UUID.test(v)).slice(0, 100);
}

/**
 * ADR-0186: "Accepted work reopened" for the reviewers named on the acceptances a correction
 * reopened. For every affected version (the corrected ones and every earlier version whose
 * lineage runs through them), the same undecided rows as the `knowledge_correction` item
 * (`undecidedCorrections`, read here as the tenant's service principal, which reads no restricted
 * knowledge: a lineage with a restricted step is never planned), planned for the reviewers still
 * waiting on one of them who are active members allowed to decide. The version and its current
 * correction (head and its invalidation) are the episode, so several acceptances of one reviewer
 * plan one row per device, a replayed event plans nothing new, and a later head is a new episode.
 * Membership, permission, the reviewer's own lineage visibility, the undecided rows and the opt-in
 * are rechecked by the sender at send, retry and click time. No title is read here.
 */
async function reopenedCandidates(trx: Trx, ev: PlannedEvent): Promise<Candidate[]> {
  const corrected = correctedIds(ev);
  if (corrected.length === 0) return [];
  const { rows } = await sql<{ id: string }>`
    WITH RECURSIVE up AS (
      SELECT k.id, 0 AS depth FROM knowledge_items k
       WHERE k.tenant_id = auth.current_tenant_id() AND k.id = ANY(${corrected}::uuid[])
      UNION
      SELECT p.id, up.depth + 1 FROM knowledge_items p
        JOIN up ON p.superseded_by = up.id
       WHERE p.tenant_id = auth.current_tenant_id() AND up.depth < 10000
    )
    SELECT DISTINCT id FROM up LIMIT 1000`.execute(trx);
  const tenantId = (await sql<{ t: string }>`SELECT auth.current_tenant_id() AS t`.execute(trx))
    .rows[0]?.t;
  if (!tenantId || rows.length === 0) return [];
  const reopened = await undecidedCorrections(trx, tenantId, {
    knowledgeIds: rows.map((r) => r.id),
  });
  const reviewers = [...new Set(reopened.flatMap((c) => c.reviewers))];
  if (reviewers.length === 0) return [];
  const members = await trx
    .selectFrom('memberships')
    .select(['user_id', 'role'])
    .where('tenant_id', '=', tenantId)
    .where('state', '=', 'active')
    .where('user_id', 'in', reviewers)
    .execute();
  const deciders = new Set(members.filter((m) => mayDecide(m.role)).map((m) => m.user_id));
  return reopened.flatMap((c) => {
    const userIds = c.reviewers.filter((u) => deciders.has(u));
    return userIds.length
      ? [
          {
            kind: 'knowledge_reopened' as const,
            recordType: 'knowledge_item' as const,
            recordId: c.knowledge_id,
            companyId: c.company_id,
            episode: knowledgeReopenedEpisode(c),
            userIds,
          },
        ]
      : [];
  });
}

/** Every queue item the event points at, as it stands now. */
async function candidates(trx: Trx, ev: PlannedEvent): Promise<Candidate[]> {
  if (!PUSH_EVENT_TYPES.has(ev.event_type)) return [];
  if (KNOWLEDGE_CORRECTION_EVENTS.has(ev.event_type)) return reopenedCandidates(trx, ev);
  if (
    ev.event_type === REVIEW_QUESTION_ASKED ||
    ev.event_type === REVIEW_QUESTION_ANSWERED ||
    ev.event_type === REVIEW_QUESTION_RETURNED
  ) {
    const c = await reviewQuestionCandidate(trx, ev);
    return c ? [c] : [];
  }
  if (ev.event_type === TRACKER_CONFLICT_DETECTED) {
    const c = await trackerConflictCandidate(trx, ev);
    return c ? [c] : [];
  }
  if (ev.event_type === RUN_OUTCOME_UNKNOWN_PERSISTED) {
    const c = await outcomeUnknownCandidate(trx, ev);
    return c ? [c] : [];
  }
  if (ev.event_type === 'MemberSuspended')
    return [
      ...(await takeoverCandidates(trx, ev)),
      ...(await planTakeoverCandidates(trx, ev)),
      ...(await strandedCandidates(trx, ev)),
    ];
  const one = await candidate(trx, ev);
  const question = await questionCandidate(trx, ev);
  return [
    ...(one ? [one] : []),
    ...(question ? [question] : []),
    ...(await strandedCandidates(trx, ev)),
    ...(STAGING_EVENTS.has(ev.event_type) ? await stagingCandidates(trx, ev) : []),
    ...(await migrationCandidates(trx, ev)),
  ];
}

/** The queue item the event points at, as it stands now; null when nothing is actionable. */
async function candidate(trx: Trx, ev: PlannedEvent): Promise<Candidate | null> {
  if (!PUSH_EVENT_TYPES.has(ev.event_type)) return null;
  if (ev.event_type === 'TaskRunIntentFailed') return handoffCandidate(trx, ev);
  if (ev.event_type === REVIEWER_CHANGED_EVENT) return reviewHandoffCandidate(trx, ev);
  // A handoff changes who answers, not who decides: only the question item (questionCandidate).
  if (ev.event_type === 'CapabilityQuestionAssigned') return null;
  if (ev.event_type === 'PlanDraftReady') return planCandidate(trx, ev);
  if (ev.event_type === 'PlanReviewHandedOff') return planHandoffCandidate(trx, ev);
  if (ev.event_type === 'PlanDraftFailed') return planFailedCandidate(trx, ev);
  if (DEPLOYMENT_EVENTS.has(ev.event_type)) return verificationCandidate(trx, ev);
  if (ev.event_type === 'TaskTransitioned' || ev.event_type === 'AgentRunFinished') {
    const taskId = ev.aggregate_type === 'task' ? ev.aggregate_id : taskIdOf(ev.payload);
    if (!taskId) return null;
    const t = await trx
      .selectFrom('tasks')
      .select(['id', 'company_id', 'state', 'version'])
      .where('id', '=', taskId)
      .executeTakeFirst();
    if (t?.state === 'ready') return reworkCandidate(trx, t.id);
    const kind = t ? TASK_KIND[t.state] : undefined;
    if (!t || !kind) return null;
    // The transition into the current state names the episode; a later return to the same
    // state is a new transition and so a new episode.
    return {
      kind,
      recordType: 'task',
      recordId: t.id,
      companyId: t.company_id,
      episode: await taskEpisode(trx, t),
    };
  }
  if (!ev.company_id) return null;
  switch (ev.aggregate_type) {
    case 'approval_request':
      if (ev.event_type !== 'ApprovalRequested') return null;
      break;
    case 'change_proposal':
      if (ev.event_type !== 'ChangeProposed') return null;
      break;
    case 'access_grant': {
      const g = await trx
        .selectFrom('access_grants')
        .select('status')
        .where('id', '=', ev.aggregate_id)
        .executeTakeFirst();
      if (g?.status !== 'requested') return null;
      break;
    }
    case 'capability_request': {
      // Who decides changes with the state (provider team, then the consumer's verification):
      // each state is its own episode.
      const c = await trx
        .selectFrom('capability_requests')
        .select('state')
        .where('id', '=', ev.aggregate_id)
        .executeTakeFirst();
      if (!c) return null;
      return {
        kind: 'approval',
        recordType: 'capability_request',
        recordId: ev.aggregate_id,
        companyId: ev.company_id,
        episode: `capability_request:${ev.aggregate_id}:${c.state}`,
      };
    }
    default:
      return null;
  }
  return {
    kind: 'approval',
    recordType: ev.aggregate_type as Candidate['recordType'],
    recordId: ev.aggregate_id,
    companyId: ev.company_id,
    episode: `${ev.aggregate_type}:${ev.aggregate_id}`,
  };
}

/**
 * Plans browser pushes for one outbox event (ADR-0058), inside the relay's service-principal
 * transaction: one pending push_deliveries row per subscription in the tenant that asked for the
 * item's kind, at most one per (subscription, episode). One event may open several items (a task
 * accepted that readies a consumer migration, a staging check that invalidates a live release). Nothing is sent here and nobody is judged
 * eligible here: the API's push sender re-checks, at send time, that the subscriber is an active
 * member who has the item in their own work queue. Returns the number of rows planned.
 */
export async function planPush(trx: Trx, tenantId: string, ev: PlannedEvent): Promise<number> {
  let planned = 0;
  for (const c of await candidates(trx, ev)) {
    const r = await sql<{ id: string }>`
      INSERT INTO push_deliveries
        (tenant_id, subscription_id, company_id, kind, record_type, record_id, episode, event_id)
      SELECT s.tenant_id, s.id, ${c.companyId}::uuid, ${c.kind}, ${c.recordType}, ${c.recordId}::uuid,
             ${c.episode}, ${ev.id}::uuid
        FROM push_subscriptions s
       WHERE s.tenant_id = ${tenantId}::uuid AND ${c.kind} = ANY(s.kinds)
         AND (${c.userIds ?? null}::uuid[] IS NULL OR s.user_id = ANY(${c.userIds ?? null}::uuid[]))
      ON CONFLICT (subscription_id, episode) DO NOTHING
      RETURNING id`.execute(trx);
    planned += r.rows.length;
  }
  return planned;
}
