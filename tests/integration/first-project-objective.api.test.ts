import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FirstDeliverableResume,
  InvitationCreated,
  Objective,
  ObjectiveDetail,
  ObjectiveList,
  Project,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';

/**
 * ADR-0188: Home's first-project form offers the chosen company's real objectives. The existing
 * objective list, project create, composite (tenant, company, objective) key, `onlyIfFirst` lock
 * and idempotency key decide: the objective is optional, must be one of this company's, a
 * replayed submission returns the same project, and when two first-project submissions race the
 * winner keeps its own objective and the loser changes nothing. Real PostgreSQL and Keycloak.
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
let bobTenant: string;

const resume = async (who = alice, company?: string) =>
  FirstDeliverableResume.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${tenant}/first-deliverable${company ? `?company=${company}` : ''}`, h)
        .expect(200)
    ).body,
  );
const company = async (slug: string, who = alice, headers = h, t = tenant) =>
  (await who.post(`/v1/tenants/${t}/companies`, { slug, name: `Co ${slug}` }, headers).expect(201))
    .body.id as string;
const objective = async (companyId: string, title: string, who = alice, headers = h) =>
  Objective.parse(
    (await who.post(`/v1/companies/${companyId}/objectives`, { title }, headers).expect(201)).body,
  );
const first = (
  companyId: string,
  slug: string,
  objectiveId: string | null,
  who = alice,
  key = randomUUID(),
) =>
  who.post(
    `/v1/companies/${companyId}/projects`,
    { slug, name: `Project ${slug}`, objectiveId, onlyIfFirst: true },
    { ...h, 'Idempotency-Key': key },
  );
const projectsIn = async (companyId: string) =>
  (
    await db.su.query<{ id: string; objective_id: string | null }>(
      `SELECT id, objective_id FROM projects WHERE company_id = $1`,
      [companyId],
    )
  ).rows;

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'first-project-objective');
  bobTenant = await createTenant(bob, 'first-project-objective-other');
  bh = { 'X-Tenant-Id': bobTenant };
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

describe('Home first project with an existing objective (ADR-0188)', () => {
  it('links the objective written before any project, and the checklist opens on that project', async () => {
    const acme = await company('acme');
    const o = await objective(acme, 'Launch the storefront');
    // Home offers Acme (no project yet) and its objective list is the company's own.
    expect((await resume(alice, acme)).firstProject.chosen?.id).toBe(acme);
    const list = ObjectiveList.parse(
      (await alice.get(`/v1/companies/${acme}/objectives`, h).expect(200)).body,
    );
    expect(list.items.map((x) => x.id)).toEqual([o.id]);

    const key = randomUUID();
    const p = Project.parse((await first(acme, 'shop', o.id, alice, key).expect(201)).body);
    expect(p.objectiveId).toBe(o.id);
    expect(await projectsIn(acme)).toEqual([{ id: p.id, objective_id: o.id }]);
    const detail = ObjectiveDetail.parse(
      (await alice.get(`/v1/objectives/${o.id}`, h).expect(200)).body,
    );
    expect(detail.projects.map((x) => x.id)).toEqual([p.id]);
    // The checklist Home continues is the new project's.
    expect((await resume()).selected?.project.id).toBe(p.id);

    // A duplicate submission (same idempotency key) replays the same project.
    const again = Project.parse((await first(acme, 'shop', o.id, alice, key).expect(201)).body);
    expect(again.id).toBe(p.id);
    expect(await projectsIn(acme)).toHaveLength(1);
  });

  it('a company with no objectives creates its first project with none', async () => {
    const bare = await company('bare');
    expect(
      ObjectiveList.parse((await alice.get(`/v1/companies/${bare}/objectives`, h).expect(200)).body)
        .items,
    ).toEqual([]);
    const p = Project.parse((await first(bare, 'bare-one', null).expect(201)).body);
    expect(p.objectiveId).toBeNull();
  });

  it('refuses a sibling company’s or another tenant’s objective, creating nothing', async () => {
    const target = await company('target');
    const sibling = await company('sibling');
    const theirs = await objective(sibling, 'Sibling goal');
    const foreignCompany = await company('foreign', bob, bh, bobTenant);
    const foreign = await objective(foreignCompany, 'Foreign goal', bob, bh);
    for (const id of [theirs.id, foreign.id, randomUUID()]) {
      const r = await first(target, 'target-one', id);
      expect(r.status).toBe(404);
      expect(r.body.code).toBe('not_found');
      expect(JSON.stringify(r.body)).not.toContain('Foreign goal');
    }
    expect(await projectsIn(target)).toEqual([]);
    // Bob cannot read this tenant's objectives either.
    const peek = await bob.get(`/v1/companies/${target}/objectives`, bh);
    expect(peek.status).toBe(404);
    // Still offered, and the valid choice works afterwards.
    expect((await resume(alice, target)).firstProject.chosen?.id).toBe(target);
  });

  it('an auditor sees the objectives but cannot create the project', async () => {
    const audited = await company('audited');
    const o = await objective(audited, 'Audited goal');
    expect(
      ObjectiveList.parse(
        (await carol.get(`/v1/companies/${audited}/objectives`, h).expect(200)).body,
      ).items.map((x) => x.id),
    ).toEqual([o.id]);
    const r = await first(audited, 'audited-one', o.id, carol);
    expect(r.status).toBe(403);
    expect(await projectsIn(audited)).toEqual([]);
  });

  it('two first-project submissions with different objectives: the winner keeps its own; the loser applies nothing', async () => {
    const race = await company('race');
    const a = await objective(race, 'Objective A');
    const b = await objective(race, 'Objective B');
    const [ra, rb] = await Promise.all([
      first(race, 'race-a', a.id, alice),
      first(race, 'race-b', b.id, dave),
    ]);
    const statuses = [ra.status, rb.status].sort();
    expect(statuses).toEqual([201, 409]);
    const [win, winObjective, lose] = ra.status === 201 ? [ra, a, rb] : [rb, b, ra];
    expect(lose.body.code).toBe('first_project_exists');
    const won = Project.parse(win.body);
    expect(won.objectiveId).toBe(winObjective.id);
    // Stored: one project, with the winner's objective (never the loser's).
    expect(await projectsIn(race)).toEqual([{ id: won.id, objective_id: winObjective.id }]);
    // Home names the winning project for the loser to continue with; reading it shows its
    // actual objective.
    const r = await resume(alice, race);
    expect(r.firstProject.created?.project.id).toBe(won.id);
    const read = Project.parse((await dave.get(`/v1/projects/${won.id}`, h).expect(200)).body);
    expect(read.objectiveId).toBe(winObjective.id);
    // A retry of the losing submission still creates nothing and changes nothing.
    const retry = await first(race, 'race-late', winObjective === a ? b.id : a.id, dave);
    expect(retry.status).toBe(409);
    expect(await projectsIn(race)).toEqual([{ id: won.id, objective_id: winObjective.id }]);
  });
});
