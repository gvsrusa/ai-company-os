import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { folderWorld, type FolderWorld } from '../support/folder-grants.js';
import { readyTask, startTurn, usageWorld, type UsageWorld } from '../support/session-usage.js';
import { signEnvelope } from '@aicos/agent-runtime';
import {
  ask,
  backend,
  envelopeFor,
  question,
  readDecisions,
  registerCommand,
  turnPath,
} from '../support/command-decisions.js';

/**
 * Cowork 14e security: who may read and decide a turn's questions, invocations and command
 * stops, and who may act as its run. Real PostgreSQL (RLS as app_runtime) and Keycloak tokens;
 * runs stay dispatched without a worker and are only marked running by the superuser.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: FolderWorld;
let u: UsageWorld;
const t: Record<string, { turn: string; run: string }> = {};
let qa: { id: string; requestDigest: string };
let cmd: string;

const suspend = (user: string, state: 'suspended' | 'active') =>
  db.su.query(`UPDATE memberships SET state = $3 WHERE user_id = $1 AND tenant_id = $2`, [
    user,
    w.tenant,
    state,
  ]);
const answer = (sid: string, tid: string, rid: string, digest: string) => ({
  path: `${turnPath(sid, tid)}/questions/${rid}/answer`,
  body: { clientDecisionId: randomUUID(), requestDigest: digest, optionIds: ['eu'] },
});

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  w = await folderWorld(api, 'decisions-sec');
  u = await usageWorld(w);
  for (const [k, sid, project] of [
    ['a', u.ids.a!, w.p.analyticsProject],
    ['b', u.ids.b!, w.p.commerceProject],
  ] as const) {
    const task = await readyTask(w, db, project, `Task ${k}`);
    t[k] = await startTurn(w.alice, w.h, sid, task, u.agent);
    await db.su.query(`UPDATE agent_runs SET state = 'running' WHERE id = $1`, [t[k]!.run]);
  }
  const b = backend(api, w.tenant, t.a!.run);
  qa = await ask(b, question({ prompt: 'SECRET-PROMPT-14E' }));
  cmd = (await registerCommand(b)).id;
}, 240_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('Cowork 14e: reading and deciding', () => {
  it('refuses anonymous callers and another tenant, revealing nothing', async () => {
    await api.anon.get(`${turnPath(u.ids.a!, t.a!.turn)}/decisions`, w.h).expect(401);
    for (const h of [w.bh, w.h]) {
      const r = await w.bob.get(`${turnPath(u.ids.a!, t.a!.turn)}/decisions`, h);
      expect([403, 404]).toContain(r.status);
      expect(JSON.stringify(r.body)).not.toContain('SECRET-PROMPT-14E');
      const a = answer(u.ids.a!, t.a!.turn, qa.id, qa.requestDigest);
      expect([403, 404]).toContain((await w.bob.post(a.path, a.body, h)).status);
    }
  });

  it('lets a session reader see but not decide, and an auditor neither decide nor stop', async () => {
    const seen = await readDecisions(w.dave, w.h, u.ids.a!, t.a!.turn);
    expect(seen.questions[0]!.prompt).toBe('SECRET-PROMPT-14E');
    const a = answer(u.ids.a!, t.a!.turn, qa.id, qa.requestDigest);
    const r = await w.dave.post(a.path, a.body, w.h);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('session_decision_authority_required');
    const audit = await w.carol.post(a.path, a.body, w.h);
    expect(audit.status).toBe(403);
    expect(audit.body.code).toBe('forbidden');
    const stop = await w.dave.post(
      `${turnPath(u.ids.a!, t.a!.turn)}/commands/${cmd}/stop`,
      { clientDecisionId: randomUUID(), generation: 1 },
      w.h,
    );
    expect(stop.status).toBe(403);
    const n = await db.su.query(`SELECT count(*)::int n FROM cowork_turn_decision_responses`);
    expect(n.rows[0].n).toBe(0);
  });

  it('refuses a foreign invocation, question or command named under another turn', async () => {
    // Session b is alice's, but the question belongs to turn a.
    const a = answer(u.ids.b!, t.b!.turn, qa.id, qa.requestDigest);
    expect((await w.alice.post(a.path, a.body, w.h)).status).toBe(404);
    const inv = await w.alice.post(
      `${turnPath(u.ids.a!, t.a!.turn)}/invocations/${qa.id}/decision`,
      { clientDecisionId: randomUUID(), requestDigest: qa.requestDigest, decision: 'allow' },
      w.h,
    );
    expect(inv.status).toBe(404);
    const stop = await w.alice.post(
      `${turnPath(u.ids.b!, t.b!.turn)}/commands/${cmd}/stop`,
      { clientDecisionId: randomUUID(), generation: 1 },
      w.h,
    );
    expect(stop.status).toBe(404);
  });

  it('cuts a suspended member off, and RLS hides the rows from a direct query', async () => {
    const dave = (await w.dave.get('/v1/me').expect(200)).body.id as string;
    await suspend(dave, 'suspended');
    try {
      const r = await w.dave.get(`${turnPath(u.ids.a!, t.a!.turn)}/decisions`, w.h);
      expect([403, 404]).toContain(r.status);
    } finally {
      await suspend(dave, 'active');
    }
    const c = new pg.Client({ connectionString: db.runtimeUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true)`,
        [w.tenant, (await w.bob.get('/v1/me').expect(200)).body.id],
      );
      const rows = await c.query(`SELECT * FROM cowork_turn_decision_requests`);
      expect(rows.rowCount).toBe(0);
      // A person cannot pose as the run.
      await c.query(`SELECT set_config('app.user_id',$1,true)`, [dave]);
      await expect(
        c.query(
          `INSERT INTO cowork_turn_commands (tenant_id,company_id,project_id,session_id,turn_id,run_id,
             client_request_id,request_digest,instance_id,generation,name,stop_supported)
           SELECT tenant_id,company_id,project_id,session_id,id,run_id,gen_random_uuid(),
             'sha256:' || repeat('0',64),'x',1,'x',true FROM cowork_session_turns WHERE id = $1`,
          [t.a!.turn],
        ),
      ).rejects.toThrow(/row-level security|permission denied/);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
  });
});

describe('Cowork 14e: acting as the run', () => {
  it('refuses a forged, expired, foreign or missing envelope', async () => {
    const path = `/v1/agent-runs/${t.a!.run}/session-decisions`;
    const outcomes: Record<string, number> = {};
    outcomes.none = (await api.anon.post(path, question())).status;
    outcomes.forged = (
      await api.anon
        .post(path, question())
        .set(
          'Authorization',
          `Bearer ${signEnvelope({ tenantId: w.tenant, runId: t.a!.run, exp: Math.floor(Date.now() / 1000) + 60 }, 'wrong-key-0123456789abcdef0123456789')}`,
        )
    ).status;
    outcomes.expired = (
      await api.anon
        .post(path, question())
        .set('Authorization', `Bearer ${envelopeFor(w.tenant, t.a!.run, -60)}`)
    ).status;
    outcomes.foreign = (
      await api.anon
        .post(path, question())
        .set('Authorization', `Bearer ${envelopeFor(w.tenant, t.b!.run)}`)
    ).status;
    expect(outcomes).toEqual({ none: 401, forged: 401, expired: 401, foreign: 401 });
    // The envelope of run b cannot read or report on run a's records.
    const b = backend(api, w.tenant, t.b!.run);
    expect((await b.status(qa.id)).status).toBe(404);
    expect((await b.receipt(cmd, { generation: 1, kind: 'exited' })).status).toBe(404);
  });

  it('refuses a run that is not a session turn and an envelope naming another tenant', async () => {
    const other = randomUUID();
    const r = await backend(api, w.tenant, other).ask(question());
    expect(r.status).toBe(404);
    const wrong = await backend(api, randomUUID(), t.a!.run).ask(question());
    expect([401, 404]).toContain(wrong.status);
  });

  it('refuses run writes once the run was cancelled', async () => {
    await db.su.query(`UPDATE agent_runs SET cancel_requested_at = now() WHERE id = $1`, [
      t.b!.run,
    ]);
    const r = await backend(api, w.tenant, t.b!.run).ask(question());
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('run_effect_refused');
  });
});
