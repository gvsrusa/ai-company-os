import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { Team, TeamList, TeamSeatControlReceipt, type TeamSeat } from '@aicos/contracts';
import type { ApiClient } from './api.js';
import { teamAssignmentWorld, type TeamAssignmentWorld } from './team-assignments.js';

/**
 * Cowork 17c test world (ADR-0230 addendum), on top of the 17b world
 * (tests/support/team-assignments.ts): `schema` (leader; alice steers it and sponsors its
 * mandate), `api` (dave steers) and `feed` (bob steers) are all held by ada, so one employee can
 * sit in three seats. carol is an auditor. `api` and `feed` are ready with a repository and no
 * run, so a wake starts their first run through the API.
 *
 * Only what a worker records is arranged directly: a run's terminal state (and the task returned
 * to ready, as a person would before a retry) and a lost heartbeat. The effect fence is called as
 * the API calls it, as `app_runtime` in the tenant's scope.
 */
export interface TeamSeatWorld extends TeamAssignmentWorld {
  teamsUrl: string;
  createTeam: (who: ApiClient, body: Record<string, unknown>) => ReturnType<ApiClient['post']>;
  seatsBody: (over?: Record<string, unknown>) => Record<string, unknown>;
  list: (who: ApiClient) => Promise<TeamList>;
  team: (who: ApiClient, id: string) => Promise<Team>;
  seat: (who: ApiClient, team: string, key: string) => Promise<TeamSeat>;
  control: (
    who: ApiClient,
    s: TeamSeat,
    kind: string,
    over?: { clientRequestId?: string; version?: number; note?: string },
  ) => ReturnType<ApiClient['post']>;
  receipt: (r: { body: unknown }) => TeamSeatControlReceipt;
  /** The run's terminal state as the worker records it; the task returns to ready. */
  finish: (run: string, state: 'failed' | 'cancelled' | 'succeeded') => Promise<void>;
  /** `run_effect_fence` as the API calls it: null when the run may act, else the refusal. */
  fence: (run: string) => Promise<string | null>;
  runCount: () => Promise<number>;
}

export async function teamSeatWorld(slug: string): Promise<TeamSeatWorld> {
  const w = await teamAssignmentWorld(slug);
  const { h, q, ids, tasks } = w;
  const teamsUrl = `/v1/objectives/${w.objective}/teams`;
  const team = async (who: ApiClient, id: string) =>
    Team.parse((await who.get(`/v1/teams/${id}`, h).expect(200)).body);
  return {
    ...w,
    teamsUrl,
    createTeam: (who, body) => who.post(teamsUrl, body, h),
    seatsBody: (over = {}) => ({
      draftId: w.draftId,
      clientRequestId: `team-${randomUUID()}`,
      name: 'API team',
      workspace: 'task_records',
      seats: [
        { assignmentKey: 'schema', agentId: ids.ada, role: 'leader' },
        { assignmentKey: 'api', agentId: ids.ada, role: 'member' },
        { assignmentKey: 'feed', agentId: ids.ada, role: 'member' },
      ],
      ...over,
    }),
    list: async (who) =>
      TeamList.parse((await who.get(`${teamsUrl}?draftId=${w.draftId}`, h).expect(200)).body),
    team,
    seat: async (who, id, key) => {
      const t = await team(who, id);
      const s = t.seats.find((x) => x.assignment.key === key && x.state !== 'removed');
      if (!s) throw new Error(`no seat for ${key}`);
      return s;
    },
    control: (who, s, kind, over = {}) =>
      who.post(
        `/v1/teams/${s.teamId}/seats/${s.id}/controls`,
        {
          kind,
          clientRequestId: over.clientRequestId ?? `ctl-${randomUUID()}`,
          ...(over.note ? { note: over.note } : {}),
        },
        { ...h, 'If-Match': `"${over.version ?? s.version}"` },
      ),
    receipt: (r) => TeamSeatControlReceipt.parse(r.body),
    finish: async (run, state) => {
      await q(
        `UPDATE agent_runs SET state = $2, outcome = CASE WHEN $2 = 'succeeded' THEN 'succeeded' ELSE 'failed' END,
                ended_at = now(), failure_reason = CASE WHEN $2 = 'succeeded' THEN NULL ELSE 'boom' END
          WHERE id = $1`,
        [run, state],
      );
      await q(
        `UPDATE tasks SET state = 'ready' WHERE id = (SELECT task_id FROM agent_runs WHERE id = $1)`,
        [run],
      );
    },
    fence: async (run) => {
      const c = new pg.Client({ connectionString: w.db.runtimeUrl });
      await c.connect();
      try {
        await c.query('BEGIN');
        await c.query(
          `SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)`,
          [w.tenant, ids.alice],
        );
        await c.query('SELECT run_effect_fence($1::uuid, $2::uuid)', [w.tenant, run]);
        return null;
      } catch (e) {
        return (e as Error).message;
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        await c.end();
      }
    },
    runCount: async () =>
      Number(
        (
          await q<{ n: string }>(`SELECT count(*) AS n FROM agent_runs WHERE task_id = ANY($1)`, [
            [tasks.api, tasks.feed, tasks.schema],
          ])
        )[0]!.n,
      ),
  };
}
