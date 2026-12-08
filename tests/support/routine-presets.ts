import { createHash, randomUUID } from 'node:crypto';
import {
  ConversationRoutineList,
  RecurringRoutine,
  RoutineDraftPreview,
  RoutineOccurrencePage,
  type RoutineDraftTerms,
} from '@aicos/contracts';
import { recurrenceWorld, type RecurrenceWorld } from './recurrence.js';
import type { ApiClient } from './api.js';

/**
 * Cowork 19c test helpers (ADR-0231 addendum 2) on the 19b recurrence world: conversations and
 * their messages (written as the database owner, like 19b's tests), and the draft, ledger and
 * Run now calls.
 */
export interface PresetWorld extends RecurrenceWorld {
  conversation: (owner: string, revision?: number) => Promise<string>;
  say: (session: string, sequence: number, author: string, body: string) => Promise<string>;
  dterms: (over?: Partial<RoutineDraftTerms>) => RoutineDraftTerms;
  dpreview: (
    who: ApiClient,
    session: string,
    over?: Partial<RoutineDraftTerms>,
  ) => Promise<RoutineDraftPreview>;
  dapprove: (
    who: ApiClient,
    session: string,
    over?: Partial<RoutineDraftTerms>,
  ) => Promise<RecurringRoutine>;
  routinesOf: (who: ApiClient, session: string) => Promise<ConversationRoutineList>;
  ledger: (who: ApiClient, routine: string, query?: string) => Promise<RoutineOccurrencePage>;
  runNow: (
    who: ApiClient,
    routine: string,
    revision: number,
    key?: string,
  ) => ReturnType<ApiClient['post']>;
}

const sha = (s: string) => `sha256:${createHash('sha256').update(s, 'utf8').digest('hex')}`;

export async function presetWorld(slug: string): Promise<PresetWorld> {
  const w = await recurrenceWorld(slug);
  const conversation = async (owner: string, revision = 3) => {
    const id = randomUUID();
    await w.q(
      `INSERT INTO cowork_sessions (id, tenant_id, company_id, project_id, owner_id,
                                    client_session_id, title, revision)
       VALUES ($1, $2, $3, $4, $5, gen_random_uuid(), 'Weekly digest thread', $6)`,
      [id, w.tenant, w.p.company, w.p.commerceProject, owner, revision],
    );
    return id;
  };
  const say = async (session: string, sequence: number, author: string, body: string) => {
    const id = randomUUID();
    await w.q(
      `INSERT INTO cowork_session_messages (id, tenant_id, session_id, sequence, author_id,
                                            client_message_id, body, content_digest)
       VALUES ($1, $2, $3, $4, $5, gen_random_uuid(), $6, $7)`,
      [id, w.tenant, session, sequence, author, body, sha(body)],
    );
    return id;
  };
  const dterms = (over: Partial<RoutineDraftTerms> = {}): RoutineDraftTerms => ({
    agentId: w.agent,
    title: 'Weekday digest',
    instruction: 'Summarize what changed in the commerce project.',
    preset: { presetId: 'hourly', presetRevision: 1, minute: 0 },
    timeZone: 'UTC',
    endsAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    ...over,
  });
  const dpreview = async (who: ApiClient, session: string, over = {}) => {
    const r = await who.post(
      `/v1/cowork-sessions/${session}/routine-drafts/preview`,
      dterms(over),
      w.h,
    );
    if (r.status !== 200) throw new Error(`preview: ${r.status} ${JSON.stringify(r.body)}`);
    return RoutineDraftPreview.parse(r.body);
  };
  const dapprove = async (who: ApiClient, session: string, over = {}) => {
    const t = dterms(over);
    const shown = await dpreview(who, session, t);
    const r = await who.post(
      `/v1/cowork-sessions/${session}/routine-drafts`,
      { ...t, previewBasis: shown.basis },
      { ...w.h, 'Idempotency-Key': randomUUID() },
    );
    if (r.status !== 201) throw new Error(`approve: ${r.status} ${JSON.stringify(r.body)}`);
    return RecurringRoutine.parse(r.body);
  };
  const routinesOf = async (who: ApiClient, session: string) =>
    ConversationRoutineList.parse(
      (await who.get(`/v1/cowork-sessions/${session}/routines`, w.h).expect(200)).body,
    );
  const ledger = async (who: ApiClient, routine: string, query = '') =>
    RoutineOccurrencePage.parse(
      (await who.get(`/v1/recurring-routines/${routine}/occurrences${query}`, w.h).expect(200))
        .body,
    );
  const runNow = (who: ApiClient, routine: string, revision: number, key = randomUUID()) =>
    who.post(
      `/v1/recurring-routines/${routine}/run-now`,
      { revision },
      { ...w.h, 'Idempotency-Key': key },
    );
  return { ...w, conversation, say, dterms, dpreview, dapprove, routinesOf, ledger, runNow };
}
