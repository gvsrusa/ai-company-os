import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  AgentRun,
  CoworkRosterPage,
  InvitationCreated,
  MemberList,
  Task,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Cowork 02 — company roster: who may read it and what it never discloses (DECISIONS.md §4).
 * Real PostgreSQL (RLS) and real Keycloak tokens. No worker listens on the task queue, so the
 * runs started here stay queued as the API recorded them.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member, suspended and reinstated below
let bob: ApiClient; // owner of another tenant, no membership in alice's
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const ifm = (v: number, base = h) => ({ ...base, 'If-Match': `"${v}"` });
const path = (company: string, q = '') => `/v1/companies/${company}/cowork/roster${q}`;
const read = async (who: ApiClient, company: string, q = '', headers = h) =>
  CoworkRosterPage.parse((await who.get(path(company, q), headers).expect(200)).body);

async function memberVersion(userId: string) {
  return MemberList.parse(
    (await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
  ).items.find((m) => m.userId === userId)!.version;
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue: `cowork-roster-sec-${randomUUID()}` });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'cowork-roster-sec');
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
  h = { 'X-Tenant-Id': tenant };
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
      },
      ifm(0),
    )
    .expect(200);
  const hire = async (company: string, slug: string, name: string) =>
    Agent.parse(
      (
        await alice
          .post(
            `/v1/companies/${company}/agents`,
            {
              slug,
              name,
              roleTitle: 'Analyst',
              instructions: 'Do the task.',
              allowedTools: ['task_details'],
              modelRoute: 'test:scripted',
            },
            h,
          )
          .expect(201)
      ).body,
    ).id;
  ids.ada = await hire(p.company, 'ada', 'Ada');
  ids.ben = await hire(p.company, 'ben', 'Ben');
  const t = Task.parse(
    (await alice.post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'Secret' }, h)).body,
  );
  await alice
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'x' }, ifm(t.version))
    .expect(200);
  ids.run = AgentRun.parse(
    (await alice.post(`/v1/tasks/${t.id}/runs`, { agentId: ids.ada }, h).expect(202)).body,
  ).id;

  // A second company in the same tenant, with its own project and employee.
  ids.other = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'globex', name: 'Globex' })
      .expect(201)
  ).body.id;
  ids.otherProject = (
    await alice
      .post(`/v1/companies/${ids.other}/projects`, { slug: 'ledger', name: 'Ledger' }, h)
      .expect(201)
  ).body.id;
  ids.otto = await hire(ids.other, 'otto', 'Otto');

  ids.bobTenant = await createTenant(bob, 'cowork-roster-sec-b');
  bh = { 'X-Tenant-Id': ids.bobTenant };
  ids.bobCompany = (
    await bob.post(`/v1/tenants/${ids.bobTenant}/companies`, { slug: 'bco', name: 'B' }).expect(201)
  ).body.id;
  for (const [k, v] of Object.entries(ids)) if (!v) throw new Error(`setup failed for ${k}`);
}, 180_000);
afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('Cowork roster isolation', () => {
  it('is a uniform 404 for another tenant and for non-members', async () => {
    // Bob has no membership in alice's tenant.
    for (const company of [p.company, randomUUID()]) {
      const r = await bob.get(path(company), h).expect(404);
      expect(r.body.code).toBe('not_found');
    }
    // In his own tenant, alice's company does not exist.
    await bob.get(path(p.company), bh).expect(404);
    // And alice cannot read bob's company through either tenant.
    await alice.get(path(ids.bobCompany!), h).expect(404);
    await alice.get(path(ids.bobCompany!), bh).expect(404);
    // Without a token there is nothing to read.
    await api.anon.get(path(p.company), h).expect(401);
  });

  it('lets every member role read, an auditor included, the same roster', async () => {
    const owner = await read(alice, p.company);
    expect(owner.items.map((e) => e.name)).toEqual(['Ada', 'Ben']);
    expect((await read(carol, p.company)).items).toEqual(owner.items);
    expect((await read(dave, p.company)).items).toEqual(owner.items);
    // The roster is read-only: there is no write on it for anyone.
    await carol.post(path(p.company), {}, h).expect(404); // no write route exists
    // An auditor still cannot start the work the roster shows.
    const t = Task.parse(
      (await alice.post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'Aud' }, h)).body,
    );
    await carol.post(`/v1/tasks/${t.id}/runs`, { agentId: ids.ben }, h).expect(403);
  });

  it('refuses a project of another company, even one the caller can read', async () => {
    // Alice can read both companies; their ids still do not mix.
    await read(alice, ids.other!, `?projectId=${ids.otherProject}`);
    for (const [company, project] of [
      [p.company, ids.otherProject],
      [ids.other, p.commerceProject],
      [p.company, randomUUID()],
    ] as const) {
      const r = await alice.get(path(company!, `?projectId=${project}`), h).expect(404);
      expect(r.body.code).toBe('not_found');
    }
    // Each company's roster holds only its own employees and runs.
    const globex = await read(alice, ids.other!);
    expect(globex.items.map((e) => e.name)).toEqual(['Otto']);
    expect(JSON.stringify(globex)).not.toContain(ids.run);
    expect(JSON.stringify(globex)).not.toContain('Secret');
  });

  it('binds the cursor to the actor, tenant, company and filter', async () => {
    const first = await read(alice, p.company, '?limit=1');
    expect(first.items.map((e) => e.name)).toEqual(['Ada']);
    const c = encodeURIComponent(first.nextCursor!);
    expect((await read(alice, p.company, `?limit=1&cursor=${c}`)).items.map((e) => e.name)).toEqual(
      ['Ben'],
    );
    for (const [who, company, q] of [
      [alice, p.company, `?projectId=${p.commerceProject}&cursor=${c}`], // another filter
      [alice, ids.other, `?cursor=${c}`], // another company
      [dave, p.company, `?cursor=${c}`], // another person
      [carol, p.company, `?cursor=${c}`],
      [alice, p.company, `?cursor=${c.slice(0, -2)}xx`], // tampered
    ] as const) {
      const r = await who.get(path(company!, q), h).expect(400);
      expect(r.body.code).toBe('invalid_cursor');
    }
  });

  it('validates the query strictly', async () => {
    for (const q of [
      '?limit=0',
      '?limit=101',
      '?projectId=nope',
      '?companyId=' + p.company,
      '?cursor=',
    ])
      await alice.get(path(p.company, q), h).expect(400);
    await alice.get(path('not-a-uuid'), h).expect(400);
  });

  it('hides everything once access is revoked between the list and the detail', async () => {
    const before = await read(dave, p.company);
    const ada = before.items.find((e) => e.name === 'Ada')!;
    expect(ada.queued).toBe(1);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/suspension`,
        { reason: 'Away for a while' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    // The roster, the employee's history and the run it pointed to are all gone for dave.
    await dave.get(path(p.company), h).expect(404);
    await dave.get(`/v1/agents/${ada.agentId}/runs`, h).expect(404);
    await dave.get(`/v1/agent-runs/${ada.runs[0]!.runId}`, h).expect(404);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/reinstatement`,
        { reason: 'Back on the team' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    expect((await read(dave, p.company)).items).toEqual(before.items);
  });
});
