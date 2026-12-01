import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FirstDeliverableResume, InvitationCreated, Project, Task } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';

/**
 * ADR-0171: Home carries onboarding across the company-to-project gap. Companies that have never
 * had a project are derived from the projects themselves (archived or accepted ones count), the
 * first project is created only while the company still has none, under the project-create
 * permission and idempotency, and a teammate's project wins the race instead of a second one.
 * Real PostgreSQL and Keycloak tokens.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner, the founder
let carol: ApiClient; // auditor
let dave: ApiClient; // member, the teammate
let bob: ApiClient; // owner of another tenant
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
type Resume = ReturnType<typeof FirstDeliverableResume.parse>;

const resume = async (who = alice, company?: string): Promise<Resume> =>
  FirstDeliverableResume.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${tenant}/first-deliverable${company ? `?company=${company}` : ''}`, h)
        .expect(200)
    ).body,
  );
const company = async (slug: string, name: string, who = alice, headers = h, t = tenant) =>
  (await who.post(`/v1/tenants/${t}/companies`, { slug, name }, headers).expect(201)).body
    .id as string;
const first = (companyId: string, slug: string, who = alice, key = randomUUID()) =>
  who.post(
    `/v1/companies/${companyId}/projects`,
    { slug, name: `Project ${slug}`, onlyIfFirst: true },
    { ...h, 'Idempotency-Key': key },
  );
const projectsIn = async (companyId: string) =>
  Number(
    (
      await db.su.query<{ n: string }>(`SELECT count(*) AS n FROM projects WHERE company_id = $1`, [
        companyId,
      ])
    ).rows[0]?.n,
  );
const allProjects = async () =>
  Number((await db.su.query<{ n: string }>(`SELECT count(*) AS n FROM projects`)).rows[0]?.n);

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'first-project-onboarding');
  bh = { 'X-Tenant-Id': await createTenant(bob, 'first-project-onboarding-other') };
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  h = { 'X-Tenant-Id': tenant };
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('First project onboarding from Home (ADR-0171)', () => {
  it('walks a new tenant from company creation to the new project’s checklist', async () => {
    expect((await resume()).firstProject).toEqual({
      companies: [],
      more: false,
      chosen: null,
      created: null,
    });
    const acme = await company('acme', 'Acme');
    // Returning to Home (a refresh) offers Acme's first project; reading creates nothing.
    const before = await allProjects();
    const r = await resume();
    expect(r.firstProject).toEqual({
      companies: [{ id: acme, name: 'Acme' }],
      more: false,
      chosen: { id: acme, name: 'Acme' },
      created: null,
    });
    expect(r.selected).toBeNull();
    expect(await resume(alice, acme)).toMatchObject({ firstProject: { chosen: { id: acme } } });
    expect(await allProjects()).toBe(before);

    const p = Project.parse((await first(acme, 'shop').expect(201)).body);
    expect(p.companyId).toBe(acme);
    // Acme is no longer offered; the new project is the one in setup, with its own checklist.
    const after = await resume();
    expect(after.firstProject).toEqual({ companies: [], more: false, chosen: null, created: null });
    expect(after.selected).toMatchObject({ project: { id: p.id }, company: { id: acme } });
    const s = (
      await alice.at(native.publicUrl).get(`/v1/projects/${p.id}/coding-setup`, h).expect(200)
    ).body as {
      steps: unknown[];
    };
    expect(after.selected?.total).toBe(s.steps.length);
    // Asking for Acme now names its project instead of offering a second one.
    expect((await resume(alice, acme)).firstProject).toEqual({
      companies: [],
      more: false,
      chosen: null,
      created: {
        company: { id: acme, name: 'Acme' },
        project: { id: p.id, name: p.name },
        status: 'active',
      },
    });
  });

  it('lets the founder choose between two empty companies by name', async () => {
    const zeta = await company('zeta', 'Zeta Works');
    const beta = await company('beta', 'Beta Labs');
    const r = await resume();
    expect(r.firstProject.companies.map((c) => c.name)).toEqual(['Beta Labs', 'Zeta Works']);
    expect(r.firstProject.chosen).toEqual({ id: beta, name: 'Beta Labs' });
    expect((await resume(alice, zeta)).firstProject.chosen).toEqual({
      id: zeta,
      name: 'Zeta Works',
    });
    await first(zeta, 'zeta-one').expect(201);
    expect((await resume()).firstProject.companies.map((c) => c.id)).toEqual([beta]);
    await first(beta, 'beta-one').expect(201);
  });

  it('counts an archived project and a project with accepted work as projects', async () => {
    const old = await company('oldco', 'Old Co');
    await alice
      .post(`/v1/companies/${old}/projects`, { slug: 'gone', name: 'Gone', status: 'archived' }, h)
      .expect(201);
    const done = await company('doneco', 'Done Co');
    const shipped = Project.parse(
      (
        await alice
          .post(`/v1/companies/${done}/projects`, { slug: 'shipped', name: 'Shipped' }, h)
          .expect(201)
      ).body,
    );
    const t = Task.parse(
      (await alice.post(`/v1/projects/${shipped.id}/tasks`, { title: 'Ship it' }, h).expect(201))
        .body,
    );
    // An acceptance only a run reaches is arranged, as in first-deliverable-home.api.test.ts.
    for (const st of ['ready', 'running', 'in_review', 'accepted'])
      await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [t.id, st]);
    await db.su.query(
      `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
       VALUES ($1,$2,$3,'in_review','accepted','human',$4,'ok',$5)`,
      [tenant, done, t.id, (await dave.get('/v1/me').expect(200)).body.id, randomUUID()],
    );
    const r = await resume();
    expect(r.firstProject.companies).toEqual([]);
    expect(r.candidates.map((c) => c.project.id)).not.toContain(shipped.id);
    // Neither is offered a first project, even when asked for, and neither accepts one.
    expect((await resume(alice, old)).firstProject).toMatchObject({
      chosen: null,
      created: { company: { id: old }, project: { name: 'Gone' }, status: 'archived' },
    });
    expect((await resume(alice, done)).firstProject.created?.project.id).toBe(shipped.id);
    for (const c of [old, done]) {
      const res = await first(c, `again-${c.slice(0, 6)}`).expect(409);
      expect(res.body.code).toBe('first_project_exists');
      expect(await projectsIn(c)).toBe(1);
    }
  });

  it('offers the teammate’s project when they win the race', async () => {
    const race = await company('raceco', 'Race Co');
    expect((await resume(alice, race)).firstProject.chosen?.id).toBe(race);
    // The founder's form is open; the teammate creates the first project from the company page.
    const theirs = Project.parse(
      (
        await dave
          .post(`/v1/companies/${race}/projects`, { slug: 'theirs', name: 'Theirs' }, h)
          .expect(201)
      ).body,
    );
    const res = await first(race, 'mine').expect(409);
    expect(res.body.code).toBe('first_project_exists');
    expect(await projectsIn(race)).toBe(1);
    expect((await resume(alice, race)).firstProject.created).toEqual({
      company: { id: race, name: 'Race Co' },
      project: { id: theirs.id, name: 'Theirs' },
      status: 'active',
    });

    // Two first-project submissions at once: exactly one project.
    const both = await company('bothco', 'Both Co');
    const results = await Promise.all([first(both, 'left'), first(both, 'right', dave)]);
    expect(results.map((x) => x.status).sort()).toEqual([201, 409]);
    expect(await projectsIn(both)).toBe(1);
  });

  it('replays a repeated submit instead of creating twice', async () => {
    const rep = await company('repco', 'Rep Co');
    const key = randomUUID();
    const a = Project.parse((await first(rep, 'once', alice, key).expect(201)).body);
    const b = Project.parse((await first(rep, 'once', alice, key).expect(201)).body);
    expect(b.id).toBe(a.id);
    expect(await projectsIn(rep)).toBe(1);
    // The same key with other values is refused, not a second project.
    await first(rep, 'twice', alice, key).expect(422);
    expect(await projectsIn(rep)).toBe(1);
  });

  it('shows an auditor the offer but refuses their project', async () => {
    const audit = await company('auditco', 'Audit Co');
    expect((await resume(carol)).firstProject.chosen).toEqual({ id: audit, name: 'Audit Co' });
    const res = await first(audit, 'nope', carol).expect(403);
    expect(res.body.code).toBe('forbidden');
    expect(await projectsIn(audit)).toBe(0);
    await first(audit, 'audit-one', dave).expect(201);
  });

  it('refuses another tenant’s company and malformed input', async () => {
    const theirs = await company('bobco', 'Bob Co', bob, bh, bh['X-Tenant-Id']);
    const r = await alice
      .at(native.publicUrl)
      .get(`/v1/tenants/${tenant}/first-deliverable?company=${theirs}`, h)
      .expect(404);
    expect(r.body.code).toBe('not_found');
    await alice
      .at(native.publicUrl)
      .get(`/v1/tenants/${tenant}/first-deliverable?company=${randomUUID()}`, h)
      .expect(404);
    await alice
      .at(native.publicUrl)
      .get(`/v1/tenants/${tenant}/first-deliverable?company=nope`, h)
      .expect(400);
    // Another tenant's company is not found to the founder, and nothing is created there.
    const res = await first(theirs, 'sneak').expect(404);
    expect(res.body.code).toBe('not_found');
    expect(await projectsIn(theirs)).toBe(0);
    // Bob does not see Alice's companies offered.
    const other = FirstDeliverableResume.parse(
      (
        await bob
          .at(native.publicUrl)
          .get(`/v1/tenants/${bh['X-Tenant-Id']}/first-deliverable`, bh)
          .expect(200)
      ).body,
    );
    expect(other.firstProject.companies).toEqual([{ id: theirs, name: 'Bob Co' }]);
    // onlyIfFirst must be a boolean; the body stays strict.
    await alice
      .post(`/v1/companies/${theirs}/projects`, { slug: 'x-y-z', name: 'X', onlyIfFirst: 'yes' }, h)
      .expect(400);
  });
});
