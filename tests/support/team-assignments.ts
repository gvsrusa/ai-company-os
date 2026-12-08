import { createHash, randomUUID } from 'node:crypto';
import { signEnvelope } from '@aicos/agent-runtime';
import {
  AgentRun,
  RunMandate,
  Task,
  TeamAssignment,
  TeamAssignmentBoard,
  TeamAssignmentResult,
} from '@aicos/contracts';
import type { ApiClient } from './api.js';
import { TEST_ENVELOPE_KEY } from './env.js';
import { teamMailWorld, type TeamMailWorld } from './team-mail.js';

/**
 * Cowork 17b test world (ADR-0230 addendum), on top of the 17a world (tests/support/team-mail.ts):
 *
 * - `schema` is the leader: alice (its reviewer) sponsors an active mandate for it (budget
 *   1 000 000, review share 100 000, so a 900 000 envelope), and the schema run works under it.
 * - `api` (steward dave) and `feed` (steward bob) are the children, both held by ada; both are
 *   ready with a repository so a child run can be started through the API after admission.
 *
 * Only what a worker records is arranged directly: the leader run's mandate link (the platform
 * sets it when it starts a mandated run), model spend reservations, run events and run artifacts.
 */
export interface TeamAssignmentWorld extends TeamMailWorld {
  mandate: RunMandate;
  leaderRun: string;
  board: (who: ApiClient) => Promise<TeamAssignmentBoard>;
  propose: (who: ApiClient, body: Record<string, unknown>) => ReturnType<ApiClient['post']>;
  terms: (child: string, over?: Record<string, unknown>) => Record<string, unknown>;
  one: (who: ApiClient, id: string) => Promise<TeamAssignment>;
  decide: (
    who: ApiClient,
    a: TeamAssignment,
    action: 'review' | 'admission' | 'removal' | 'child-run',
    body?: Record<string, unknown>,
  ) => ReturnType<ApiClient['post']>;
  /** Starts a run of a child assignment through the API (held by ada, on the idle queue). */
  startRun: (key: string) => Promise<string>;
  /** A model spend reservation for a run: settled, held or of unknown outcome. */
  spend: (run: string, state: 'settled' | 'held' | 'ambiguous', micros: number) => Promise<void>;
  /** The run's last observed event, moved back past the heartbeat window. */
  loseHeartbeat: (run: string) => Promise<void>;
  /** A file the run wrote: its artifact and digest. */
  write: (run: string, text: string) => Promise<{ artifact: string; digest: string }>;
  stage: (
    who: ApiClient,
    id: string,
    body: Record<string, unknown>,
  ) => Promise<TeamAssignmentResult>;
  envelope: (run: string) => string;
  asRun: (
    run: string,
    path: string,
    body: Record<string, unknown>,
    token?: string,
  ) => ReturnType<ApiClient['post']>;
  sha: (text: string) => string;
}

export async function teamAssignmentWorld(slug: string): Promise<TeamAssignmentWorld> {
  const w = await teamMailWorld(slug);
  const { alice, h, tasks, ids, q } = w;
  const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
  const task = async (id: string) =>
    Task.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body.task);
  const mandate = RunMandate.parse(
    (
      await alice
        .post(
          `/v1/tasks/${tasks.schema}/mandates`,
          {
            agentId: ids.ada,
            reviewerAgentId: ids.rex,
            permittedOperations: ['implement'],
            budgetMicros: 1_000_000,
            reviewShareMicros: 100_000,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
          { ...h, 'Idempotency-Key': randomUUID() },
        )
        .expect(201)
    ).body,
  );
  // The schema run is the leader's current run; the platform links a mandated run at start.
  await q(`UPDATE agent_runs SET mandate_id = $2 WHERE id = $1`, [w.file.run, mandate.id]);
  for (const key of ['api', 'feed']) {
    const id = tasks[key]!;
    await alice
      .patch(`/v1/tasks/${id}`, { repositoryId: ids.repo }, ifm((await task(id)).version))
      .expect(200);
    await alice
      .post(
        `/v1/tasks/${id}/transitions`,
        { to: 'ready', reason: 'go' },
        ifm((await task(id)).version),
      )
      .expect(200);
  }
  const url = `/v1/objectives/${w.objective}/team-assignments`;
  const sha = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
  const envelope = (run: string) =>
    signEnvelope(
      { runId: run, tenantId: w.tenant, exp: Math.floor(Date.now() / 1000) + 600 },
      TEST_ENVELOPE_KEY,
    );
  return {
    ...w,
    mandate,
    leaderRun: w.file.run,
    sha,
    envelope,
    board: async (who) =>
      TeamAssignmentBoard.parse((await who.get(`${url}?draftId=${w.draftId}`, h).expect(200)).body),
    propose: (who, body) => who.post(url, body, h),
    terms: (child, over = {}) => ({
      draftId: w.draftId,
      leaderKey: 'schema',
      childKey: child,
      clientRequestId: `req-${randomUUID()}`,
      scope: { summary: `Build ${child} on the orders schema`, paths: ['db', 'src/api'] },
      capMicros: 300_000,
      expiresAt: new Date(Date.now() + 1_800_000).toISOString(),
      ...over,
    }),
    one: async (who, id) =>
      TeamAssignment.parse((await who.get(`/v1/team-assignments/${id}`, h).expect(200)).body),
    decide: (who, a, action, body = {}) =>
      who.post(`/v1/team-assignments/${a.id}/${action}`, body, ifm(a.generation)),
    startRun: async (key) =>
      AgentRun.parse(
        (
          await alice
            .post(
              `/v1/tasks/${tasks[key]}/runs`,
              { agentId: ids.ada },
              { ...h, 'Idempotency-Key': randomUUID() },
            )
            .expect(202)
        ).body,
      ).id,
    spend: async (run, state, micros) => {
      const month = new Date().toISOString().slice(0, 7) + '-01';
      await q(
        `INSERT INTO project_spend_months (tenant_id, company_id, project_id, month, held_micros, calls)
         VALUES ($1,$2,$3,$4::date,0,0) ON CONFLICT DO NOTHING`,
        [w.tenant, w.p.company, w.p.commerceProject, month],
      );
      await q(
        `INSERT INTO model_spend_reservations (tenant_id, company_id, project_id, month, run_kind, run_id,
           agent_run_id, attempt_key, step, attempt, route, prompt_per_1k_micros, completion_per_1k_micros,
           reserved_micros, state, settled_micros, resolved_at)
         VALUES ($1,$2,$3,$4::date,'task_run',$5,$5,$6,'1',1,'test:scripted',0,0,$7,$8,
                 CASE WHEN $8 = 'settled' THEN $7::bigint END, CASE WHEN $8 <> 'held' THEN now() END)`,
        [
          w.tenant,
          w.p.company,
          w.p.commerceProject,
          month,
          run,
          `${run}:${randomUUID()}`,
          micros,
          state,
        ],
      );
    },
    loseHeartbeat: async (run) => {
      // run_events are append-only; the owner moves this run's history back an hour.
      await w.db.su.query(
        `BEGIN;
         ALTER TABLE run_events DISABLE TRIGGER run_events_immutable;
         UPDATE run_events SET created_at = now() - interval '1 hour' WHERE run_id = '${run}';
         ALTER TABLE run_events ENABLE TRIGGER run_events_immutable;
         COMMIT;`,
      );
      await q(
        `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload, created_at)
         SELECT $1, $2, $3, coalesce(max(seq), 0) + 1, 'TOOL_SUCCEEDED', '{"tool":"task_details"}',
                now() - interval '1 hour'
           FROM run_events WHERE run_id = $3`,
        [w.tenant, w.p.company, run],
      );
    },
    write: async (run, text) => {
      const digest = sha(text);
      const artifact = (
        await q<{ id: string }>(
          `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
           VALUES ($1,$2,'file_content','text/plain; charset=utf-8',$3,$4,$5,$6) RETURNING id`,
          [w.tenant, w.p.company, digest, Buffer.byteLength(text), Buffer.from(text), run],
        )
      )[0]!.id;
      return { artifact, digest };
    },
    stage: async (who, id, body) =>
      TeamAssignmentResult.parse(
        (await who.post(`/v1/team-assignments/${id}/results`, body, h).expect(201)).body,
      ),
    asRun: (run, path, body, token) =>
      w.api.anon
        .post(`/v1/agent-runs/${run}/${path}`, body)
        .set('Authorization', `Bearer ${token ?? envelope(run)}`),
  };
}
