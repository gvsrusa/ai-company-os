import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CompanyAdmissionLimits,
  InvitationCreated,
  MemberList,
  RunIntent,
  Task,
  TaskDetail,
} from '@aicos/contracts';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { pgUrl } from '../support/env.js';

/**
 * Cowork 15 (ADR-0221) — who may authorize unattended paid work, what the admission view
 * discloses, and that nobody writes admission state directly. Real PostgreSQL (RLS) and real
 * Keycloak tokens; no worker listens on the task queue.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member, suspended and reinstated below
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let bp: Portfolio;
let tenant: string;
let btenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let agent: string;
const ids: Record<string, string> = {};
const ifm = (v: number | string, base = h) => ({ ...base, 'If-Match': `"${v}"` });
const path = (company: string) => `/v1/companies/${company}/admission-limits`;
const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();
const body = (per = 500_000, rolling = 5_000_000, expiresAt = inDays(7)) => ({
  perOccurrenceMicros: per,
  rolling24hMicros: rolling,
  expiresAt,
});
const read = async (who: ApiClient, company = p.company, headers = h) =>
  CompanyAdmissionLimits.parse((await who.get(path(company), headers).expect(200)).body);
const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;

async function memberVersion(userId: string) {
  return MemberList.parse(
    (await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
  ).items.find((m) => m.userId === userId)!.version;
}

async function task() {
  return Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${p.commerceProject}/tasks`,
          { title: 'Nightly export', description: 'Do it.' },
          h,
        )
        .expect(201)
    ).body,
  );
}

/** Unattended work: authorized in advance, started when its last dependency is removed. */
async function unattended() {
  const t = await task();
  const d = await task();
  await alice
    .post(`/v1/tasks/${t.id}/dependencies`, { dependsOnTaskId: d.id, reason: 'needs it' }, h)
    .expect(201);
  const v = TaskDetail.parse((await alice.get(`/v1/tasks/${t.id}`, h).expect(200)).body).task
    .version;
  RunIntent.parse(
    (
      await alice
        .put(`/v1/tasks/${t.id}/run-intent`, { agentId: agent, expiresAt: inDays(6) }, ifm(v))
        .expect(200)
    ).body,
  );
  await alice.delete(`/v1/tasks/${t.id}/dependencies/${d.id}`, h);
  const [run] = await q<{ id: string }>('SELECT id FROM agent_runs WHERE task_id = $1', [t.id]);
  if (!run) throw new Error('the released task started no run');
  return run.id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue: `fair-admission-sec-${randomUUID()}` });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'fair-admission-sec');
  btenant = await createTenant(bob, 'fair-admission-sec-b');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': btenant };
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id;
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);
  bp = await seedPortfolio(bob, btenant);
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 3,
        maxToolCalls: 2,
        maxTotalTokens: 50_000,
        maxDurationSeconds: 120,
        maxCostMicros: 2_000_000,
      },
      ifm(0),
    )
    .expect(200);
  agent = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'builder',
          name: 'Builder',
          roleTitle: 'Engineer',
          instructions: 'Build it.',
          allowedTools: ['task_details'],
          modelRoutes: ['test:scripted'],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}, 180_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('admission limits: authentication, tenancy and roles', () => {
  it('refuses unauthenticated callers', async () => {
    await api.anon.get(path(p.company), h).expect(401);
    await api.anon.put(path(p.company), body(), ifm(0)).expect(401);
  });

  it('never discloses or changes another tenant’s company', async () => {
    // With his own tenant header the company does not exist; with alice's he has no membership.
    await bob.get(path(p.company), bh).expect(404);
    await bob.put(path(p.company), body(), ifm(0, bh)).expect(404);
    expect([403, 404]).toContain((await bob.get(path(p.company), h)).status);
    expect([403, 404]).toContain((await bob.put(path(p.company), body(), ifm(0))).status);
    // Same answer for a company that does not exist anywhere: nothing to infer.
    await alice.get(path(randomUUID()), h).expect(404);
    await alice.get(path(bp.company), h).expect(404);
    await alice.get(path('not-a-uuid'), h).expect(400);
    expect(await q('SELECT 1 FROM company_admission_limits')).toEqual([]);
  });

  it('lets every role read, but only an owner authorize (not a member, auditor or admin)', async () => {
    const seen = await read(carol);
    expect(seen).toMatchObject({ status: 'none', version: 0, changePermitted: false });
    expect((await read(dave)).changePermitted).toBe(false);
    expect((await read(alice)).changePermitted).toBe(true);
    for (const who of [carol, dave]) {
      const res = await who.put(path(p.company), body(), ifm(0)).expect(403);
      expect(res.body.code).toBeTruthy();
    }
    // An admin manages the company but still cannot consent to unattended spend.
    await q(`UPDATE memberships SET role = 'admin' WHERE tenant_id = $1 AND user_id = $2`, [
      tenant,
      ids.dave,
    ]);
    await dave.put(path(p.company), body(), ifm(0)).expect(403);
    expect((await read(dave)).changePermitted).toBe(false);
    await q(`UPDATE memberships SET role = 'member' WHERE tenant_id = $1 AND user_id = $2`, [
      tenant,
      ids.dave,
    ]);
    expect(await q('SELECT 1 FROM company_admission_limits')).toEqual([]);
  });

  it('hides the view from a suspended member and restores it on reinstatement', async () => {
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/suspension`,
        { reason: 'Away for a while' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    expect([403, 404]).toContain((await dave.get(path(p.company), h)).status);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/reinstatement`,
        { reason: 'Back on the team' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    await read(dave);
  });
});

describe('admission limits: validation and compare-and-set', () => {
  it('refuses out-of-bounds, mistyped and over-posted bodies as invalid input (400)', async () => {
    for (const bad of [
      body(1_000_001),
      body(1, 10_000_001),
      body(2, 1),
      body(-1),
      { ...body(), perOccurrenceMicros: 0.5 },
      { ...body(), perOccurrenceMicros: '1' },
      body(1, 1, new Date(Date.now() - 1000).toISOString()),
      body(1, 1, inDays(31)),
      body(1, 1, 'tomorrow'),
      { ...body(), tenantId: randomUUID() },
      { perOccurrenceMicros: 1, rolling24hMicros: 1 },
    ]) {
      await alice.put(path(p.company), bad, ifm(0)).expect(400);
    }
    expect(await q('SELECT 1 FROM company_admission_limits')).toEqual([]);
  });

  it('requires If-Match and refuses a stale version without writing', async () => {
    await alice.put(path(p.company), body(), h).expect(428);
    await alice.put(path(p.company), body(), ifm(3)).expect(412);
    const res = await alice.put(path(p.company), body(), ifm(0)).expect(200);
    expect(res.headers.etag).toBe('"1"');
    expect(CompanyAdmissionLimits.parse(res.body)).toMatchObject({
      version: 1,
      status: 'active',
      perOccurrenceMicros: 500_000,
    });
    // A second owner tab that still holds version 0 does not overwrite it.
    await alice.put(path(p.company), body(1_000_000, 10_000_000), ifm(0)).expect(412);
    expect((await read(alice)).perOccurrenceMicros).toBe(500_000);
    const [audit] = await q<{ n: string }>(
      `SELECT count(*) AS n FROM audit_events WHERE action = 'company.admission_limits_set'`,
    );
    expect(Number(audit!.n)).toBe(1);
  });
});

describe('admission state: no direct writes and no bypass of the bounds', () => {
  it('app_runtime reads only its active tenant and writes nothing directly', async () => {
    await asRuntime(db.runtimeUrl, { userId: ids.alice, tenantId: tenant }, async (c) => {
      expect((await c.query('SELECT 1 FROM company_admission_limits')).rowCount).toBe(1);
    });
    await asRuntime(db.runtimeUrl, { userId: ids.alice, tenantId: btenant }, async (c) => {
      expect((await c.query('SELECT 1 FROM company_admission_limits')).rowCount).toBe(0);
    });
    for (const sql of [
      `UPDATE company_admission_limits SET per_occurrence_micros = 1000000`,
      `DELETE FROM company_admission_limits`,
      `INSERT INTO admission_requests (tenant_id) VALUES ('${tenant}')`,
      `UPDATE admission_requests SET state = 'admitted'`,
      `UPDATE admission_reservations SET reserved_micros = 1000000`,
      `DELETE FROM admission_reservations`,
    ]) {
      await asRuntime(db.runtimeUrl, { userId: ids.alice, tenantId: tenant }, async (c) => {
        await expect(c.query(sql)).rejects.toMatchObject({ code: '42501' });
      });
    }
  });

  it('only an owner context can call the limits function, even directly', async () => {
    await asRuntime(db.runtimeUrl, { userId: ids.dave, tenantId: tenant }, async (c) => {
      await expect(
        c.query(
          `SELECT auth.admission_limits_set($1, 1, 1000000, 10000000, now() + interval '1 day')`,
          [p.company],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    });
    // An owner of tenant B cannot write limits for tenant A's company through its own context.
    const bobId = (await bob.get('/v1/me').expect(200)).body.id as string;
    await asRuntime(db.runtimeUrl, { userId: bobId, tenantId: btenant }, async (c) => {
      await expect(
        c.query(
          `SELECT auth.admission_limits_set($1, 0, 1000000, 10000000, now() + interval '1 day')`,
          [p.company],
        ),
      ).rejects.toThrow();
    });
    expect((await read(alice)).version).toBe(1);
  });

  it('the run-bound worker has no privilege on admission state', async () => {
    const c = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
    await c.connect();
    try {
      for (const sql of [
        'SELECT 1 FROM admission_requests',
        'SELECT 1 FROM admission_reservations',
        'SELECT 1 FROM company_admission_limits',
        `UPDATE admission_reservations SET outstanding_micros = 0`,
      ]) {
        await expect(c.query(sql)).rejects.toMatchObject({ code: '42501' });
      }
    } finally {
      await c.end();
    }
  });

  it('a project spend cap holds unattended work even with an owner authorization', async () => {
    const limit = (await alice.get(`/v1/projects/${p.commerceProject}/spend-limit`, h).expect(200))
      .body as { version: number };
    await alice
      .put(`/v1/projects/${p.commerceProject}/spend-limit`, { limitMicros: 0 }, ifm(limit.version))
      .expect(200);
    const run = await unattended();
    const [r] = await q<{ state: string; reason: string; bound: string }>(
      'SELECT state, reason, bound FROM admission_requests WHERE run_id = $1',
      [run],
    );
    expect(r).toMatchObject({ state: 'held', reason: 'project_cap', bound: 'project' });
    expect(
      await q(
        `SELECT 1 FROM admission_reservations s JOIN admission_requests r ON r.id = s.request_id WHERE r.run_id = $1`,
        [run],
      ),
    ).toEqual([]);
    const seen = (await read(carol)).requests.find((x) => x.runId === run);
    expect(seen).toMatchObject({ disposition: 'held', reason: 'projectCap' });
    // Bob's view of his own company never lists alice's requests.
    expect((await read(bob, bp.company, bh)).requests).toEqual([]);
  });
});
