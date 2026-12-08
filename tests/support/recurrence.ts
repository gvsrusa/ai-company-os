import { randomUUID } from 'node:crypto';
import {
  AgentRun,
  RecurringResumePreview,
  RecurringRoutine,
  RecurringRoutinePreview,
  type RecurringRoutineTerms,
} from '@aicos/contracts';
import { routineWorld, utcMinute, type RoutineWorld } from './routines.js';
import type { ApiClient } from './api.js';

/**
 * Cowork 19b test helpers (ADR-0231 addendum) on the 19a routine world: preview/approve a
 * recurring schedule, read it, and arrange time by moving a schedule's anchor, cursor,
 * occurrences and creation back together (only the immutability triggers are bypassed).
 */
export interface RecurrenceWorld extends RoutineWorld {
  rterms: (over?: Partial<RecurringRoutineTerms>) => RecurringRoutineTerms;
  rpreview: (
    who: ApiClient,
    over?: Partial<RecurringRoutineTerms>,
  ) => Promise<RecurringRoutinePreview>;
  rapprove: (who: ApiClient, over?: Partial<RecurringRoutineTerms>) => Promise<RecurringRoutine>;
  rread: (who: ApiClient, id: string) => Promise<RecurringRoutine>;
  rshift: (routine: string, minutes: number) => Promise<void>;
  resumePreview: (who: ApiClient, id: string) => Promise<RecurringResumePreview>;
  /** A queued run of the world's employee (no worker listens). */
  queuedRun: () => Promise<string>;
}

/** An interval schedule anchored two minutes from now (UTC wall clock). */
export const intervalSoon = (everySeconds: number) => ({
  kind: 'interval' as const,
  everySeconds,
  anchorLocalTime: utcMinute(new Date(Date.now() + 2 * 60_000)),
});

export async function recurrenceWorld(slug: string): Promise<RecurrenceWorld> {
  const w = await routineWorld(slug);
  const base = `/v1/companies/${w.p.company}/recurring-routines`;
  const rterms = (over: Partial<RecurringRoutineTerms> = {}): RecurringRoutineTerms => ({
    projectId: w.p.commerceProject,
    agentId: w.agent,
    title: 'Quarter-hour check',
    instruction: 'Check the commerce project and summarize what changed.',
    schedule: intervalSoon(900),
    timeZone: 'UTC',
    endsAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    ...over,
  });
  const rpreview = async (who: ApiClient, over: Partial<RecurringRoutineTerms> = {}) =>
    RecurringRoutinePreview.parse(
      (await who.post(`${base}/preview`, rterms(over), w.h).expect(200)).body,
    );
  const rapprove = async (who: ApiClient, over: Partial<RecurringRoutineTerms> = {}) => {
    const t = rterms(over);
    const shown = await rpreview(who, t);
    const res = await who.post(base, { ...t, previewBasis: shown.basis }, w.h);
    if (res.status !== 201) throw new Error(`approve: ${res.status} ${JSON.stringify(res.body)}`);
    return RecurringRoutine.parse(res.body);
  };
  const rread = async (who: ApiClient, id: string) =>
    RecurringRoutine.parse((await who.get(`/v1/recurring-routines/${id}`, w.h).expect(200)).body);
  const rshift = (routine: string, minutes: number) =>
    w.arrange(
      `WITH v AS (UPDATE routine_revisions SET anchor_at = anchor_at - make_interval(mins => $2),
                         created_at = created_at - make_interval(mins => $2)
                   WHERE routine_id = $1 RETURNING 1),
            o AS (UPDATE routine_occurrences SET due_at = due_at - make_interval(mins => $2),
                         created_at = created_at - make_interval(mins => $2)
                   WHERE routine_id = $1 RETURNING 1),
            r AS (UPDATE routines SET created_at = created_at - make_interval(mins => $2)
                   WHERE id = $1 RETURNING 1)
       UPDATE routine_schedules SET cursor_at = cursor_at - make_interval(mins => $2)
        WHERE routine_id = $1`,
      [routine, minutes],
    );
  const resumePreview = async (who: ApiClient, id: string) =>
    RecurringResumePreview.parse(
      (await who.get(`/v1/recurring-routines/${id}/resume-preview`, w.h).expect(200)).body,
    );
  const queuedRun = async () => {
    const t = (
      await w.alice
        .post(`/v1/projects/${w.p.commerceProject}/tasks`, { title: `Plan ${randomUUID()}` }, w.h)
        .expect(201)
    ).body;
    await w.alice
      .post(
        `/v1/tasks/${t.id}/transitions`,
        { to: 'ready', reason: 'go' },
        { ...w.h, 'If-Match': `"${t.version}"` },
      )
      .expect(200);
    const r = AgentRun.parse(
      (
        await w.alice
          .post(
            `/v1/tasks/${t.id}/runs`,
            { agentId: w.agent },
            { ...w.h, 'Idempotency-Key': randomUUID() },
          )
          .expect(202)
      ).body,
    );
    return r.id;
  };
  return { ...w, rterms, rpreview, rapprove, rread, rshift, resumePreview, queuedRun };
}
