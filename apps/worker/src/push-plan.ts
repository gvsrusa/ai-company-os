import { sql, type Transaction } from 'kysely';
import type { DB, PushKind } from '@aicos/database';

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
    'task' | 'change_proposal' | 'access_grant' | 'capability_request' | 'approval_request';
  recordId: string;
  companyId: string;
  /** The queue item's episode: the same item becoming actionable again is a new episode. */
  episode: string;
}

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
]);

const TASK_KIND: Partial<Record<string, PushKind>> = {
  in_review: 'task_review',
  failed: 'failed_run',
  blocked: 'blocked_task',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function uuidOf(payload: unknown, key: 'taskId' | 'intentId'): string | null {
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

/** The queue item the event points at, as it stands now; null when nothing is actionable. */
async function candidate(trx: Trx, ev: PlannedEvent): Promise<Candidate | null> {
  if (!PUSH_EVENT_TYPES.has(ev.event_type)) return null;
  if (ev.event_type === 'TaskRunIntentFailed') return handoffCandidate(trx, ev);
  if (ev.event_type === 'TaskTransitioned' || ev.event_type === 'AgentRunFinished') {
    const taskId = ev.aggregate_type === 'task' ? ev.aggregate_id : taskIdOf(ev.payload);
    if (!taskId) return null;
    const t = await trx
      .selectFrom('tasks')
      .select(['id', 'company_id', 'state', 'version'])
      .where('id', '=', taskId)
      .executeTakeFirst();
    const kind = t ? TASK_KIND[t.state] : undefined;
    if (!t || !kind) return null;
    // The transition into the current state names the episode; a later return to the same
    // state is a new transition and so a new episode.
    const x = await trx
      .selectFrom('task_transitions')
      .select('id')
      .where('task_id', '=', t.id)
      .where('to_state', '=', t.state)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
    return {
      kind,
      recordType: 'task',
      recordId: t.id,
      companyId: t.company_id,
      episode: `task:${t.id}:${x ? x.id : `v${t.version}`}`,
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
 * item's kind, at most one per (subscription, episode). Nothing is sent here and nobody is judged
 * eligible here: the API's push sender re-checks, at send time, that the subscriber is an active
 * member who has the item in their own work queue. Returns the number of rows planned.
 */
export async function planPush(trx: Trx, tenantId: string, ev: PlannedEvent): Promise<number> {
  const c = await candidate(trx, ev);
  if (!c) return 0;
  const r = await sql<{ id: string }>`
    INSERT INTO push_deliveries
      (tenant_id, subscription_id, company_id, kind, record_type, record_id, episode, event_id)
    SELECT s.tenant_id, s.id, ${c.companyId}::uuid, ${c.kind}, ${c.recordType}, ${c.recordId}::uuid,
           ${c.episode}, ${ev.id}::uuid
      FROM push_subscriptions s
     WHERE s.tenant_id = ${tenantId}::uuid AND ${c.kind} = ANY(s.kinds)
    ON CONFLICT (subscription_id, episode) DO NOTHING
    RETURNING id`.execute(trx);
  return r.rows.length;
}
