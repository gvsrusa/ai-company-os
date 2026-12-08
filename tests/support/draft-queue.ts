import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { signEnvelope } from '@aicos/agent-runtime';
import {
  CoworkSessionCreated,
  DraftQueue,
  ExecutionPolicy,
  QueuedDraftResult,
  RunInterjectionList,
  SessionTurnList,
  Task,
  TurnCreated,
  TurnPreview,
  type SessionTurnIdentity,
} from '@aicos/contracts';
import { TEST_ENVELOPE_KEY, type ApiClient } from './api.js';
import { folderWorld, type FolderWorld } from './folder-grants.js';
import type { TestDatabase } from './db.js';
import type { RustTestApi } from './native-api.js';

/**
 * Cowork 14d (ADR-0242) fixtures: a tenant with an owner (alice), a member (dave) and an auditor
 * (carol), another tenant (bob), one active AI employee and two sessions: A in analytics (shared
 * with dave and carol as participants) and B in commerce. No worker listens, so dispatched runs
 * stay queued; the superuser only marks tasks ready and ends turns to stand in for completion.
 */
export interface QueueWorld extends FolderWorld {
  db: TestDatabase;
  agent: string;
  ids: Record<string, string>;
  queue: (who: ApiClient, sid: string) => Promise<DraftQueue>;
  add: (
    who: ApiClient,
    sid: string,
    body: Record<string, unknown>,
  ) => ReturnType<ApiClient['post']>;
  queued: (
    who: ApiClient,
    sid: string,
    body: Record<string, unknown>,
  ) => Promise<QueuedDraftResult>;
  submit: (
    who: ApiClient,
    sid: string,
    draft: string,
    body: Record<string, unknown>,
  ) => ReturnType<ApiClient['post']>;
  readyTask: (project: string, title: string) => Promise<string>;
  /** Starts one governed turn in session `sid` (as alice) and returns its identity. */
  turn: (sid: string, task: string) => Promise<SessionTurnIdentity>;
  envelope: (run: string, tenant?: string) => string;
  asRun: (
    run: string,
    token?: string,
  ) => {
    fetch: () => ReturnType<ApiClient['get']>;
    ack: (id: string, body: object) => ReturnType<ApiClient['post']>;
  };
  fetched: (run: string) => Promise<RunInterjectionList>;
  endTurn: (turn: string, state?: 'completed' | 'failed' | 'cancelled') => Promise<void>;
}

export async function queueWorld(api: RustTestApi, db: TestDatabase, slug: string) {
  const w = await folderWorld(api, slug);
  const ids: Record<string, string> = {};
  for (const [k, who] of [
    ['alice', w.alice],
    ['dave', w.dave],
    ['carol', w.carol],
  ] as const)
    ids[k] = (await who.get('/v1/me').expect(200)).body.id as string;
  const cur = ExecutionPolicy.parse(
    (await w.alice.get(`/v1/companies/${w.p.company}/execution-policy`, w.h).expect(200)).body,
  );
  await w.alice
    .put(
      `/v1/companies/${w.p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 6,
        maxToolCalls: 6,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 120,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      { ...w.h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);
  const agent = (
    await w.alice
      .post(
        `/v1/companies/${w.p.company}/agents`,
        {
          slug: 'ada',
          name: 'Ada',
          roleTitle: 'Engineer',
          instructions: 'Work.',
          allowedTools: ['task_details'],
          modelRoutes: ['test:scripted'],
        },
        w.h,
      )
      .expect(201)
  ).body.id as string;
  const session = async (project: string, title: string) =>
    CoworkSessionCreated.parse(
      (
        await w.alice
          .post(
            `/v1/projects/${project}/cowork-sessions`,
            { title, clientSessionId: randomUUID() },
            w.h,
          )
          .expect(201)
      ).body,
    ).session.id;
  ids.a = await session(w.p.analyticsProject, 'Funnel');
  ids.b = await session(w.p.commerceProject, 'Exports');
  let rev = 0;
  for (const u of [ids.dave!, ids.carol!])
    await w.alice
      .put(
        `/v1/cowork-sessions/${ids.a}/participants/${u}`,
        { canManage: false },
        { ...w.h, 'If-Match': `"${rev++}"` },
      )
      .expect(200);
  const q$ = (sid: string) => `/v1/cowork-sessions/${sid}/draft-queue`;
  const readyTask = async (project: string, title: string) => {
    const t = Task.parse(
      (await w.alice.post(`/v1/projects/${project}/tasks`, { title }, w.h).expect(201)).body,
    );
    await db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [t.id]);
    return t.id;
  };
  const envelope = (run: string, tenant = w.tenant) =>
    signEnvelope(
      { runId: run, tenantId: tenant, exp: Math.floor(Date.now() / 1000) + 600 },
      TEST_ENVELOPE_KEY,
    );
  const asRun = (run: string, token?: string) => ({
    fetch: () =>
      w.api.anon
        .get(`/v1/agent-runs/${run}/interjections`)
        .set('Authorization', `Bearer ${token ?? envelope(run)}`),
    ack: (id: string, body: object) =>
      w.api.anon
        .post(`/v1/agent-runs/${run}/interjections/${id}/acknowledgement`, body)
        .set('Authorization', `Bearer ${token ?? envelope(run)}`),
  });
  const world: QueueWorld = {
    ...w,
    db,
    agent,
    ids,
    readyTask,
    envelope,
    asRun,
    queue: async (who, sid) => DraftQueue.parse((await who.get(q$(sid), w.h).expect(200)).body),
    add: (who, sid, body) => who.post(q$(sid), body, w.h),
    queued: async (who, sid, body) => {
      const r = await who.post(q$(sid), body, w.h);
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return QueuedDraftResult.parse(r.body);
    },
    submit: (who, sid, draft, body) => who.post(`${q$(sid)}/${draft}/submit`, body, w.h),
    turn: async (sid, task) => {
      const command = { name: 'run' as const, taskId: task, agentId: agent };
      const p = await w.alice.post(`/v1/cowork-sessions/${sid}/turns/preview`, { command }, w.h);
      expect(p.status, JSON.stringify(p.body)).toBe(200);
      const v = TurnPreview.parse(p.body);
      const r = await w.alice.post(
        `/v1/cowork-sessions/${sid}/turns`,
        {
          clientSendId: randomUUID(),
          expectedRevision: v.sessionRevision,
          body: 'Go ahead.',
          command,
          effectDigest: v.effectDigest,
        },
        w.h,
      );
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const t = TurnCreated.parse(r.body).turn;
      return { sessionId: sid, turnId: t.id, runId: t.runId, toolRevision: t.toolRevision };
    },
    fetched: async (run) => {
      const r = await asRun(run).fetch();
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return RunInterjectionList.parse(r.body);
    },
    endTurn: async (turn, state = 'completed') => {
      await db.su.query(`UPDATE cowork_session_turns SET state = $2 WHERE id = $1`, [turn, state]);
    },
  };
  return world;
}

export async function turnCount(who: ApiClient, h: Record<string, string>, sid: string) {
  return SessionTurnList.parse(
    (await who.get(`/v1/cowork-sessions/${sid}/turns`, h).expect(200)).body,
  ).items.length;
}
