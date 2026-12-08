import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BlueprintVersionSummary,
  InvitationCreated,
  MemberList,
  RoleQualificationList,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { writeCatalog } from '../support/role-qualification.js';

/**
 * Cowork 23f — who may read role qualifications, and what the projection may disclose. A fixture
 * catalog (test-only `AICOS_ROLE_MANIFEST_DIR`) binds the Excel role to rules that only bob's
 * tenant has captured, and records evidence whose task is bob's. Alice must see neither bob's
 * template nor his evidence records; bob must not see alice's company. Real PostgreSQL (RLS) and
 * real Keycloak tokens.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant, no membership in alice's
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let pa: Portfolio;
let pb: Portfolio;
let dir: string;
const ids: Record<string, string> = {};
const RULES = 'You are the Excel Creator. Reconcile every total to its source.';

const path = (company: string) => `/v1/companies/${company}/role-qualifications`;
const read = async (who: ApiClient, company: string, headers = h) =>
  (await who.get(path(company), headers).expect(200)).body as unknown;
async function memberVersion(userId: string) {
  return MemberList.parse(
    (await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
  ).items.find((m) => m.userId === userId)!.version;
}

beforeAll(async () => {
  db = await createTestDatabase();
  const seed = await startRustApi(db);
  const a = await seed.as('alice@alpha.test');
  const b = await seed.as('bob@beta.test');
  const c = await seed.as('carol@alpha.test');
  tenant = await createTenant(a, 'role-qual-sec');
  h = { 'X-Tenant-Id': tenant };
  pa = await seedPortfolio(a, tenant, 'rqs-a');
  const inv = InvitationCreated.parse(
    (await a.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await c.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.carol = (await c.get('/v1/me').expect(200)).body.id;
  ids.otherCompany = (
    await a
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'rqs-other', name: 'Other' })
      .expect(201)
  ).body.id;
  ids.aliceTask = (
    await a
      .post(
        `/v1/projects/${pa.analyticsProject}/tasks`,
        { title: 'Alice task', description: 'x', acceptanceCriteria: ['Done'] },
        h,
      )
      .expect(201)
  ).body.id;

  // Bob's tenant: the only template with the bound rules, and the evidence task.
  ids.bobTenant = await createTenant(b, 'role-qual-sec-b');
  bh = { 'X-Tenant-Id': ids.bobTenant };
  pb = await seedPortfolio(b, ids.bobTenant, 'rqs-b');
  await b
    .post(
      `/v1/companies/${pb.company}/agents`,
      {
        slug: 'excel',
        name: 'Excel',
        roleTitle: 'Excel',
        instructions: RULES,
        allowedTools: ['task_details'],
        modelRoute: 'ollama:qwen3:4b',
      },
      bh,
    )
    .expect(201);
  const bp = (
    await b.post(`/v1/companies/${pb.company}/blueprints`, { name: 'Bob office' }, bh).expect(201)
  ).body.id as string;
  ids.bobBlueprint = bp;
  ids.bobVersion = BlueprintVersionSummary.parse(
    (await b.post(`/v1/companies/${pb.company}/blueprints/${bp}/versions`, {}, bh).expect(201))
      .body,
  ).id;
  ids.bobTask = (
    await b
      .post(
        `/v1/projects/${pb.analyticsProject}/tasks`,
        { title: 'Bob secret workbook', description: 'x', acceptanceCriteria: ['Done'] },
        bh,
      )
      .expect(201)
  ).body.id;
  ids.bobOther = (
    await b
      .post(`/v1/tenants/${ids.bobTenant}/companies`, { slug: 'rqs-b2', name: 'B2' })
      .expect(201)
  ).body.id;
  await seed.close();

  dir = writeCatalog({
    bind: { 'excel-creator': { roleKey: 'agent:excel', rules: RULES } },
    qualifyOperations: true,
    evidence: [
      {
        id: 'ev-excel',
        role: 'excel-creator',
        references: { taskId: ids.bobTask, runId: randomUUID(), productionJobId: randomUUID() },
      },
    ],
  });
  api = await startRustApi(db, { env: { AICOS_ROLE_MANIFEST_DIR: dir } });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
}, 240_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('Cowork 23f role qualification authorization and disclosure', () => {
  it('requires a token and a membership; other tenants and companies see nothing', async () => {
    await api.anon.get(path(pa.company)).set(h).expect(401);
    for (const company of [pa.company, randomUUID()])
      expect((await bob.get(path(company), h).expect(404)).body.code).toBe('not_found');
    // Alice's company does not exist in bob's tenant, nor bob's in alice's.
    await bob.get(path(pa.company), bh).expect(404);
    await alice.get(path(pb.company), h).expect(404);
    await alice.get(path(pb.company), bh).expect(404);
    await alice.get(path('not-a-uuid'), h).expect(400);
    await alice.get(`${path(pa.company)}?companyId=${pb.company}`, h).expect(400);
  });

  it('never discloses another tenant’s template, task, run or artifact ids', async () => {
    const body = await read(alice, pa.company);
    const l = RoleQualificationList.parse(body);
    const excel = l.items.find((r) => r.id === 'excel-creator')!;
    // The revision is qualified (release evidence), but alice's tenant cannot see bob's template.
    expect(excel.qualification.state).toBe('qualified');
    expect(excel.destination).toMatchObject({ state: 'notInstallable', template: null });
    expect(excel.destination.blockers.map((b) => b.code)).toEqual(['template_not_visible']);
    expect(excel.available).toBe(false);
    expect(excel.qualification.evidence).toMatchObject({
      references: { taskId: null, runId: null, productionJobId: null, readerReceiptId: null },
      referencesWithheld: true,
    });
    const text = JSON.stringify(body);
    for (const secret of [ids.bobTask, ids.bobVersion, ids.bobBlueprint, pb.company, ids.bobTenant])
      expect(text).not.toContain(secret);
    expect(text).not.toContain('Bob');
    expect(l.totals).toEqual({ roles: 21, qualified: 1, available: 0 });

    // Bob, in his own company, sees his template; the source company itself already has an
    // unrelated employee with the slug, so it cannot install the role there.
    const src = RoleQualificationList.parse(await read(bob, pb.company, bh));
    expect(
      src.items.find((r) => r.id === 'excel-creator')!.destination.blockers.map((b) => b.code),
    ).toEqual(['hire_conflict']);
    const mine = RoleQualificationList.parse(await read(bob, ids.bobOther!, bh));
    const own = mine.items.find((r) => r.id === 'excel-creator')!;
    expect(own.destination).toMatchObject({
      state: 'installable',
      template: { versionId: ids.bobVersion },
    });
    // Evidence records of another company are not linked, even in the same tenant.
    expect(own.qualification.evidence).toMatchObject({
      references: { taskId: null, runId: null, productionJobId: null },
      referencesWithheld: true,
    });
    const at = RoleQualificationList.parse(await read(bob, pb.company, bh));
    expect(
      at.items.find((r) => r.id === 'excel-creator')!.qualification.evidence!.references.taskId,
    ).toBe(ids.bobTask);
    expect(mine.totals.available).toBe(1);
    expect(JSON.stringify(mine)).not.toContain(pa.company);
  });

  it('lets every member read; only owners and admins may hire; suspension removes access', async () => {
    const owner = RoleQualificationList.parse(await read(alice, pa.company));
    const auditor = RoleQualificationList.parse(await read(carol, pa.company));
    expect(owner.canHire).toBe(true);
    expect(auditor.canHire).toBe(false);
    expect(auditor.totals).toEqual(owner.totals);
    expect(auditor.items.every((r) => !r.canHire)).toBe(true);
    // Reading writes nothing.
    const count = async () =>
      (
        await db.su.query<{ n: number }>(
          `SELECT ((SELECT count(*) FROM agents WHERE tenant_id = $1)
                + (SELECT count(*) FROM role_hires WHERE tenant_id = $1))::int AS n`,
          [tenant],
        )
      ).rows[0]!.n;
    const before = await count();
    await read(alice, ids.otherCompany!);
    expect(await count()).toBe(before);

    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.carol}/suspension`,
        { reason: 'Away for a while' },
        { 'If-Match': `"${await memberVersion(ids.carol!)}"` },
      )
      .expect(200);
    await carol.get(path(pa.company), h).expect(404);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.carol}/reinstatement`,
        { reason: 'Back on the team' },
        { 'If-Match': `"${await memberVersion(ids.carol!)}"` },
      )
      .expect(200);
    await carol.get(path(pa.company), h).expect(200);
  });

  it('links evidence only inside the company it was recorded in', async () => {
    const other = writeCatalog({
      bind: { 'excel-creator': { roleKey: 'agent:excel', rules: RULES } },
      qualifyOperations: true,
      evidence: [{ id: 'ev-a', role: 'excel-creator', references: { taskId: ids.aliceTask } }],
    });
    const scoped = await startRustApi(db, { env: { AICOS_ROLE_MANIFEST_DIR: other } });
    try {
      const a = await scoped.as('alice@alpha.test');
      const ev = async (co: string) =>
        RoleQualificationList.parse(await read(a, co)).items.find((r) => r.id === 'excel-creator')!
          .qualification.evidence!;
      expect(await ev(pa.company)).toMatchObject({
        references: { taskId: ids.aliceTask },
        referencesWithheld: false,
      });
      // Same tenant, another company: summarized, not linked.
      expect(await ev(ids.otherCompany!)).toMatchObject({
        references: { taskId: null },
        referencesWithheld: true,
      });
    } finally {
      await scoped.close();
      rmSync(other, { recursive: true, force: true });
    }
  });
});
