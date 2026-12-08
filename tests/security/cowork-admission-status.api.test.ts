import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AdmissionRequestStatus,
  AgentRun,
  InvitationCreated,
  MemberList,
  RunAdmission,
  Task,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Cowork 15b (ADR-0221) — who may read one admission request, and that a hidden request (another
 * company of the same tenant, another tenant, a missing one) is the same "not found" with nothing
 * to infer. Reads never write, and the status routes cannot change limits. Real PostgreSQL (RLS)
 * and Keycloak tokens; no worker listens on the task queue.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member, suspended and reinstated below
let bob: ApiClient; // owner of another tenant
let tenant: string;
let btenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let p: Portfolio; // company with the request
let p2: Portfolio; // a sibling company of the same tenant
let bp: Portfolio;
const ids: Record<string, string> = {};
const ifm = (v: number | string, base = h) => ({ ...base, 'If-Match': `"${v}"` });
const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const reqPath = (company: string, id: string) =>
  `/v1/companies/${company}/admission-requests/${id}`;
const runPath = (run: string) => `/v1/agent-runs/${run}/admission`;

async function prepare(who: ApiClient, port: Portfolio, headers: Record<string, string>) {
  await who
    .put(
      `/v1/companies/${port.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 3,
        maxToolCalls: 2,
        maxTotalTokens: 50_000,
        maxDurationSeconds: 120,
        maxCostMicros: 2_000_000,
      },
      { ...headers, 'If-Match': '"0"' },
    )
    .expect(200);
  const agent = (
    await who
      .post(
        `/v1/companies/${port.company}/agents`,
        {
          slug: 'builder',
          name: 'Builder',
          roleTitle: 'Engineer',
          instructions: 'Build it.',
          allowedTools: ['task_details'],
          modelRoutes: ['test:scripted'],
        },
        headers,
      )
      .expect(201)
  ).body.id as string;
  const t = Task.parse(
    (
      await who
        .post(
          `/v1/projects/${port.commerceProject}/tasks`,
          { title: 'Nightly export', description: 'Do it.' },
          headers,
        )
        .expect(201)
    ).body,
  );
  await who
    .post(
      `/v1/tasks/${t.id}/transitions`,
      { to: 'ready', reason: 'go' },
      { ...headers, 'If-Match': `"${t.version}"` },
    )
    .expect(200);
  const run = AgentRun.parse(
    (await who.post(`/v1/tasks/${t.id}/runs`, { agentId: agent }, headers).expect(202)).body,
  ).id;
  const [r] = await q<{ id: string }>('SELECT id FROM admission_requests WHERE run_id = $1', [run]);
  return { run, request: r!.id };
}

async function memberVersion(userId: string) {
  return MemberList.parse(
    (await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
  ).items.find((m) => m.userId === userId)!.version;
}

/** The parts of a problem a caller could compare (not the per-response instance/trace). */
const shape = (body: { status?: number; code?: string; title?: string; detail?: string }) => ({
  status: body.status,
  code: body.code,
  title: body.title,
  detail: body.detail,
});
const state = () =>
  q(
    `SELECT r.id, r.xmin::text AS x, (SELECT string_agg(s.xmin::text, ',') FROM admission_reservations s WHERE s.request_id = r.id) AS s
       FROM admission_requests r ORDER BY r.id`,
  );

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue: `admission-status-sec-${randomUUID()}` });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'admission-status-sec');
  btenant = await createTenant(bob, 'admission-status-sec-b');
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
  p = await seedPortfolio(alice, tenant);
  p2 = await seedPortfolio(alice, tenant, 'sibling');
  bp = await seedPortfolio(bob, btenant);
  const a = await prepare(alice, p, h);
  ids.run = a.run;
  ids.request = a.request;
  const s = await prepare(alice, p2, h);
  ids.siblingRun = s.run;
  ids.siblingRequest = s.request;
  const b = await prepare(bob, bp, bh);
  ids.bobRun = b.run;
  ids.bobRequest = b.request;
}, 180_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('admission request status: authentication, tenancy and roles', () => {
  it('refuses unauthenticated callers', async () => {
    await api.anon.get(reqPath(p.company, ids.request!), h).expect(401);
    await api.anon.get(runPath(ids.run!), h).expect(401);
  });

  it('lets every role of the tenant read (owner, member, auditor)', async () => {
    for (const who of [alice, dave, carol]) {
      const r = AdmissionRequestStatus.parse(
        (await who.get(reqPath(p.company, ids.request!), h).expect(200)).body,
      );
      expect(r).toMatchObject({ requestId: ids.request, runId: ids.run, companyId: p.company });
      const byRun = RunAdmission.parse((await who.get(runPath(ids.run!), h).expect(200)).body);
      expect(byRun.request?.requestId).toBe(ids.request);
    }
  });

  it('a sibling company’s, another tenant’s and a missing request are the same not found', async () => {
    const missing = shape((await alice.get(reqPath(p.company, randomUUID()), h).expect(404)).body);
    // Same tenant, the request's own id under another company of the tenant (and vice versa).
    for (const [company, id] of [
      [p2.company, ids.request!],
      [p.company, ids.siblingRequest!],
      [p.company, ids.bobRequest!],
      [bp.company, ids.bobRequest!],
      [randomUUID(), ids.request!],
    ] as const) {
      const res = await alice.get(reqPath(company, id), h).expect(404);
      expect(shape(res.body)).toEqual(missing);
      expect(JSON.stringify(res.body)).not.toMatch(/queuedAt|receivedAt|disposition/);
    }
    // Another tenant's run, and Bob reading Alice's with his own or her tenant header.
    const missingRun = shape((await alice.get(runPath(randomUUID()), h).expect(404)).body);
    expect(shape((await alice.get(runPath(ids.bobRun!), h).expect(404)).body)).toEqual(missingRun);
    await bob.get(reqPath(p.company, ids.request!), bh).expect(404);
    await bob.get(runPath(ids.run!), bh).expect(404);
    expect([403, 404]).toContain((await bob.get(reqPath(p.company, ids.request!), h)).status);
    expect([403, 404]).toContain((await bob.get(runPath(ids.run!), h)).status);
    // Malformed ids are invalid input, not a lookup.
    await alice.get(reqPath(p.company, 'not-a-uuid'), h).expect(400);
    await alice.get(reqPath('not-a-uuid', ids.request!), h).expect(400);
    await alice.get(runPath('not-a-uuid'), h).expect(400);
  });

  it('hides the request from a suspended member and restores it on reinstatement', async () => {
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/suspension`,
        { reason: 'Away for a while' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    expect([403, 404]).toContain((await dave.get(reqPath(p.company, ids.request!), h)).status);
    expect([403, 404]).toContain((await dave.get(runPath(ids.run!), h)).status);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/reinstatement`,
        { reason: 'Back on the team' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    await dave.get(reqPath(p.company, ids.request!), h).expect(200);
  });
});

describe('admission request status: read-only', () => {
  it('the status routes accept no writes and a reader cannot alter limits directly', async () => {
    const before = await state();
    for (const method of ['put', 'post', 'patch', 'delete'] as const) {
      for (const path of [reqPath(p.company, ids.request!), runPath(ids.run!)]) {
        const res =
          method === 'delete'
            ? await carol.delete(path, h)
            : await carol[method](path, { disposition: 'settled' }, h);
        expect([404, 405]).toContain(res.status);
      }
    }
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    for (const who of [carol, dave]) {
      await who
        .put(
          `/v1/companies/${p.company}/admission-limits`,
          { perOccurrenceMicros: 1_000_000, rolling24hMicros: 10_000_000, expiresAt },
          ifm(0),
        )
        .expect(403);
    }
    // Many reads by every role change no admission row.
    for (const who of [alice, carol, dave]) {
      await who.get(reqPath(p.company, ids.request!), h).expect(200);
      await who.get(runPath(ids.run!), h).expect(200);
    }
    expect(await state()).toEqual(before);
    expect(await q('SELECT 1 FROM company_admission_limits')).toEqual([]);
  });
});
