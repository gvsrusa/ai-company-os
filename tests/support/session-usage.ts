import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import {
  CoworkSessionCreated,
  ExecutionPolicy,
  Task,
  TurnCreated,
  TurnPreview,
  TurnUsage,
} from '@aicos/contracts';
import type { TestDatabase } from './db.js';
import type { ApiClient } from './api.js';
import type { FolderWorld } from './folder-grants.js';

/**
 * Cowork 08c fixtures: a session with participants, a governed turn, and the ledger records
 * an actual run writes (spend reservations, 08b key-rotation attempts, MODEL_REQUESTED windows),
 * inserted by the superuser exactly as the worker's definer functions would leave them, so the
 * projection can be checked against every outcome a provider produces (rate limit, fallback,
 * ambiguous, free, missing usage) without a paid provider.
 */
export interface UsageWorld {
  agent: string;
  ids: Record<string, string>;
}

export async function usageWorld(w: FolderWorld): Promise<UsageWorld> {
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
  for (const u of [ids.dave, ids.carol])
    await w.alice
      .put(
        `/v1/cowork-sessions/${ids.a}/participants/${u}`,
        { canManage: false },
        { ...w.h, 'If-Match': `"${rev++}"` },
      )
      .expect(200);
  return { agent, ids };
}

export async function readyTask(w: FolderWorld, db: TestDatabase, project: string, title: string) {
  const t = Task.parse(
    (await w.alice.post(`/v1/projects/${project}/tasks`, { title }, w.h).expect(201)).body,
  );
  await db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [t.id]);
  return t.id;
}

/** Reviews and confirms one `/run` turn; returns the turn and its run. */
export async function startTurn(
  who: ApiClient,
  h: Record<string, string>,
  sid: string,
  task: string,
  agent: string,
) {
  const command = { name: 'run' as const, taskId: task, agentId: agent };
  const p = await who.post(`/v1/cowork-sessions/${sid}/turns/preview`, { command }, h);
  expect(p.status, JSON.stringify(p.body)).toBe(200);
  const v = TurnPreview.parse(p.body);
  const r = await who.post(
    `/v1/cowork-sessions/${sid}/turns`,
    {
      clientSendId: randomUUID(),
      expectedRevision: v.sessionRevision,
      body: 'Go ahead.',
      command,
      effectDigest: v.effectDigest,
    },
    h,
  );
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const t = TurnCreated.parse(r.body).turn;
  return { turn: t.id, run: t.runId };
}

export const usagePath = (sid: string, tid: string) =>
  `/v1/cowork-sessions/${sid}/turns/${tid}/usage`;

export async function readUsage(
  who: ApiClient,
  h: Record<string, string>,
  sid: string,
  tid: string,
) {
  const r = await who.get(usagePath(sid, tid), h);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return TurnUsage.parse(r.body);
}

export interface Reservation {
  step: number;
  attempt?: number;
  route: string;
  state: 'held' | 'settled' | 'released' | 'ambiguous';
  key: string;
  reserved: number;
  /** prompt / completion micro-dollars per 1k tokens; 0/0 is a free route. */
  rates?: [number, number];
  tokens?: [number | null, number | null];
  settled?: number;
  createdAt: string;
}

/** A reservation of `run` as `auth.model_spend_reserve`/`settle`/`release` leave it. */
export async function reserve(db: TestDatabase, run: string, r: Reservation) {
  const [{ tenant_id, company_id, project_id }] = (
    await db.su.query(`SELECT tenant_id, company_id, project_id FROM agent_runs WHERE id = $1`, [
      run,
    ])
  ).rows as [{ tenant_id: string; company_id: string; project_id: string }];
  const month = r.createdAt.slice(0, 7) + '-01';
  await db.su.query(
    `INSERT INTO project_spend_months (tenant_id, company_id, project_id, month)
     VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
    [tenant_id, company_id, project_id, month],
  );
  const [rates, tokens] = [r.rates ?? [0, 0], r.tokens ?? [null, null]];
  await db.su.query(
    `INSERT INTO model_spend_reservations (tenant_id, company_id, project_id, month, run_kind, run_id,
       agent_run_id, attempt_key, step, attempt, route, prompt_per_1k_micros,
       completion_per_1k_micros, reserved_micros, state, prompt_tokens, completion_tokens,
       settled_micros, created_at, resolved_at)
     VALUES ($1,$2,$3,$4,'task_run',$5,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::timestamptz,
       CASE WHEN $13 = 'held' THEN NULL ELSE $17::timestamptz + interval '1 second' END)`,
    [
      tenant_id,
      company_id,
      project_id,
      month,
      run,
      `${run}:${r.key}`,
      String(r.step),
      r.attempt ?? 1,
      r.route,
      rates[0],
      rates[1],
      r.reserved,
      r.state,
      r.state === 'settled' ? tokens[0] : null,
      r.state === 'settled' ? tokens[1] : null,
      r.state === 'settled' ? (r.settled ?? 0) : null,
      r.createdAt,
    ],
  );
}

/** A key group on a seeded endpoint of the run's company (08b), for rotated attempts. */
export async function keyGroup(db: TestDatabase, run: string, owner: string, alias: string) {
  const [{ tenant_id, company_id }] = (
    await db.su.query(`SELECT tenant_id, company_id FROM agent_runs WHERE id = $1`, [run])
  ).rows as [{ tenant_id: string; company_id: string }];
  const [e] = (
    await db.su.query(
      `INSERT INTO model_endpoints (tenant_id, company_id, alias, base_url,
         price_per_1k_prompt_micros, price_per_1k_completion_micros, created_by)
       VALUES ($1,$2,$3,'https://llm.example.test/v1',100,200,$4) RETURNING id`,
      [tenant_id, company_id, alias, owner],
    )
  ).rows as [{ id: string }];
  const [g] = (
    await db.su.query(
      `INSERT INTO model_key_groups (tenant_id, company_id, endpoint_id, created_by, updated_by)
       VALUES ($1,$2,$3,$4,$4) RETURNING id`,
      [tenant_id, company_id, e.id, owner],
    )
  ).rows as [{ id: string }];
  return { tenant: tenant_id, company: company_id, endpoint: e.id, group: g.id };
}

/** One finished 08b run attempt; `spendKey` links it to its reservation (null: refused). */
export async function keyAttempt(
  db: TestDatabase,
  run: string,
  g: Awaited<ReturnType<typeof keyGroup>>,
  a: {
    route: string;
    callKey: string;
    sequence: number;
    spendKey: string | null;
    disposition: 'ok' | 'rateLimited' | 'refused' | 'ambiguous';
    httpStatus?: number;
    claimedAt: string;
  },
) {
  const reservation =
    a.spendKey === null
      ? 'none'
      : a.disposition === 'ok'
        ? 'settled'
        : a.disposition === 'ambiguous'
          ? 'kept'
          : 'released';
  await db.su.query(
    `INSERT INTO model_key_run_attempts (tenant_id, company_id, run_id, group_id, group_revision,
       endpoint_id, endpoint_version, route, call_key, sequence, position, credential_ref,
       spend_key, state, disposition, reservation, http_status, claimed_at, finished_at)
     VALUES ($1,$2,$3,$4,1,$5,1,$6,$7,$8,$8,$9,$10,'finished',$11,$12,$13,$14::timestamptz,
       $14::timestamptz + interval '1 second')`,
    [
      g.tenant,
      g.company,
      run,
      g.group,
      g.endpoint,
      a.route,
      a.callKey,
      a.sequence,
      `vault:KEY_${a.sequence}_SECRET`,
      a.spendKey === null ? null : `${run}:${a.spendKey}`,
      a.disposition,
      reservation,
      a.httpStatus ?? null,
      a.claimedAt,
    ],
  );
}

/** A run event as the worker writes it (the turn projection trigger picks it up). */
export async function runEvent(
  db: TestDatabase,
  run: string,
  seq: number,
  type: string,
  payload: object,
) {
  await db.su.query(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
     SELECT tenant_id, company_id, id, $2, $3, $4::jsonb FROM agent_runs WHERE id = $1`,
    [run, seq, type, JSON.stringify(payload)],
  );
}
