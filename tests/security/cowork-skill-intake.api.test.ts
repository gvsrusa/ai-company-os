import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvitationCreated,
  MemberList,
  SkillIntake,
  SkillRevocationImpact,
  SkillUsedBy,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { entry, skillMd } from '../support/skill-intake.js';

/**
 * Cowork 06b — who may import skill packages, install a selection, read used-by and exact
 * files, and preview/confirm a batch revocation (ADR-0223 addendum). Real PostgreSQL (RLS) and
 * real Keycloak tokens.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // member
let dave: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const company = { publisher: { kind: 'company', name: 'Acme' }, sourceRef: null };
const body = (name: string) => ({ source: 'skillMd', content: skillMd(name), ...company });
const intake = (co: string, b: object, who = alice, headers = h) =>
  who.post(`/v1/companies/${co}/skill-intakes`, b, {
    ...headers,
    'Idempotency-Key': randomUUID(),
  });
const select = (co: string, i: SkillIntake, who = alice, headers = h) =>
  who.post(
    `/v1/companies/${co}/skill-intakes/${i.id}/installations`,
    {
      items: i.items.map((x) => ({
        itemId: x.id,
        packageDigest: x.packageDigest,
        priorRevision: x.priorRevision,
      })),
    },
    { ...headers, 'Idempotency-Key': randomUUID() },
  );
const memberVersion = async (userId: string) =>
  MemberList.parse((await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body).items.find(
    (m) => m.userId === userId,
  )!.version;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'intake-sec');
  h = { 'X-Tenant-Id': tenant };
  for (const [who, role] of [
    [carol, 'member'],
    [dave, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.carol = (await carol.get('/v1/me').expect(200)).body.id;
  const co = async (slug: string, who = alice, t = tenant) =>
    (await who.post(`/v1/tenants/${t}/companies`, { slug, name: slug }).expect(201)).body
      .id as string;
  ids.co = await co('in-main');
  ids.other = await co('in-other');
  ids.bobTenant = await createTenant(bob, 'intake-sec-b');
  bh = { 'X-Tenant-Id': ids.bobTenant };
  ids.bobCo = await co('bco', bob, ids.bobTenant);
  const i = SkillIntake.parse((await intake(ids.co, body('Shared Notes')).expect(201)).body);
  ids.intake = i.id;
  await select(ids.co, i).expect(201);
  // The same key installed in the sibling company: its usage must never show in the first.
  const o = SkillIntake.parse((await intake(ids.other, body('Shared Notes')).expect(201)).body);
  await select(ids.other, o).expect(201);
  const inst = await alice.get(`/v1/companies/${ids.co}/skills/shared-notes`, h).expect(200);
  ids.version = inst.body.installation.versionId;
  const instO = await alice.get(`/v1/companies/${ids.other}/skills/shared-notes`, h).expect(200);
  ids.otherVersion = instO.body.installation.versionId;
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('skill intake authority', () => {
  it('requires authentication', async () => {
    await api.anon
      .post(`/v1/companies/${ids.co}/skill-intakes`)
      .set({ ...h, 'Idempotency-Key': randomUUID() })
      .send(body('x'))
      .expect(401);
    await api.anon.get(`/v1/companies/${ids.co}/skills/shared-notes/used-by`).set(h).expect(401);
    await api.anon
      .post(`/v1/companies/${ids.co}/skill-revocation-previews`)
      .set(h)
      .send({ versionIds: [ids.version] })
      .expect(401);
  });

  it('requires an Idempotency-Key and strict bodies', async () => {
    await alice.post(`/v1/companies/${ids.co}/skill-intakes`, body('x'), h).expect(400);
    for (const b of [
      { ...body('x'), extra: 1 },
      { ...body('x'), publisher: { kind: 'platform', name: 'X' } },
      { ...body('x'), publisher: { kind: 'thirdParty', name: 'X' } }, // no sourceRef
      { source: 'folder', entries: [{ path: 'a', type: 'pipe' }], ...company },
      { source: 'elsewhere', ...company },
    ])
      expect((await intake(ids.co, b)).status).toBe(400);
  });

  it('lets the auditor read used-by and files but not import, install or revoke', async () => {
    expect((await intake(ids.co, body('Dx'), dave)).status).toBe(403);
    const i = SkillIntake.parse((await intake(ids.co, body('For Dave')).expect(201)).body);
    expect((await select(ids.co, i, dave)).status).toBe(403);
    await dave.get(`/v1/companies/${ids.co}/skills/shared-notes/used-by`, h).expect(200);
    await dave
      .get(`/v1/companies/${ids.co}/skill-versions/${ids.version}/files?path=SKILL.md`, h)
      .expect(200);
    for (const r of [
      await dave.post(
        `/v1/companies/${ids.co}/skill-revocation-previews`,
        { versionIds: [ids.version] },
        h,
      ),
      await dave.post(
        `/v1/companies/${ids.co}/skill-revocation-batches`,
        { versionIds: [ids.version], impactDigest: `sha256:${'0'.repeat(64)}`, reason: 'x' },
        { ...h, 'Idempotency-Key': randomUUID() },
      ),
    ])
      expect(r.status).toBe(403);
  });

  it('keeps a member’s intake and draft private; a member cannot preview or confirm a revoke', async () => {
    const mine = SkillIntake.parse(
      (await intake(ids.co, body('Carol Draft'), carol).expect(201)).body,
    );
    await dave.get(`/v1/companies/${ids.co}/skill-intakes/${mine.id}`, h).expect(404);
    await alice.get(`/v1/companies/${ids.co}/skill-intakes/${mine.id}`, h).expect(200);
    // Another member's intake is not visible to carol.
    await carol.get(`/v1/companies/${ids.co}/skill-intakes/${ids.intake}`, h).expect(404);
    expect((await select(ids.co, mine, carol)).status).toBe(201);
    const draft = (await alice.get(`/v1/companies/${ids.co}/skills/carol-draft`, h).expect(200))
      .body.versions[0].id as string;
    // A draft the auditor may not see is neither used-by readable nor file readable.
    await dave.get(`/v1/companies/${ids.co}/skills/carol-draft/used-by`, h).expect(404);
    await dave
      .get(`/v1/companies/${ids.co}/skill-versions/${draft}/files?path=SKILL.md`, h)
      .expect(404);
    for (const r of [
      await carol.post(
        `/v1/companies/${ids.co}/skill-revocation-previews`,
        { versionIds: [ids.version] },
        h,
      ),
      await carol.post(
        `/v1/companies/${ids.co}/skill-revocation-batches`,
        { versionIds: [ids.version], impactDigest: `sha256:${'0'.repeat(64)}`, reason: 'x' },
        { ...h, 'Idempotency-Key': randomUUID() },
      ),
    ])
      expect(r.status).toBe(403);
  });

  it('refuses mixed company scopes: another company’s intake, version or revocation set', async () => {
    await alice.get(`/v1/companies/${ids.other}/skill-intakes/${ids.intake}`, h).expect(404);
    const i = SkillIntake.parse((await intake(ids.co, body('Scoped')).expect(201)).body);
    expect((await select(ids.other, i)).status).toBe(404);
    await alice
      .get(`/v1/companies/${ids.other}/skill-versions/${ids.version}/files?path=SKILL.md`, h)
      .expect(404);
    const mixed = await alice.post(
      `/v1/companies/${ids.co}/skill-revocation-previews`,
      { versionIds: [ids.version, ids.otherVersion] },
      h,
    );
    expect([mixed.status, mixed.body.code]).toEqual([409, 'conflict']);
    const used = SkillUsedBy.parse(
      (await alice.get(`/v1/companies/${ids.co}/skills/shared-notes/used-by`, h).expect(200)).body,
    );
    expect(used.installation!.versionId).toBe(ids.version);
    const impact = SkillRevocationImpact.parse(
      (
        await alice
          .post(
            `/v1/companies/${ids.co}/skill-revocation-previews`,
            { versionIds: [ids.version] },
            h,
          )
          .expect(200)
      ).body,
    );
    expect(impact.versions.map((v) => v.versionId)).toEqual([ids.version]);
  });

  it('discloses nothing to another tenant', async () => {
    await bob.get(`/v1/companies/${ids.co}/skill-intakes/${ids.intake}`, bh).expect(404);
    expect([403, 404]).toContain(
      (await bob.get(`/v1/companies/${ids.co}/skill-intakes/${ids.intake}`, h)).status,
    );
    expect((await intake(ids.co, body('Bob'), bob, bh)).status).toBe(404);
    await bob.get(`/v1/companies/${ids.co}/skills/shared-notes/used-by`, bh).expect(404);
    const r = await bob.post(
      `/v1/companies/${ids.bobCo}/skill-revocation-previews`,
      { versionIds: [ids.version] },
      bh,
    );
    expect([r.status, r.body.code]).toEqual([409, 'conflict']);
  });

  it('a suspended member can do nothing; the folder upload refuses an unknown entry type', async () => {
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.carol}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await memberVersion(ids.carol!)}"` },
      )
      .expect(200);
    for (const r of [
      await intake(ids.co, body('Late'), carol),
      await carol.get(`/v1/companies/${ids.co}/skills/shared-notes/used-by`, h),
    ])
      expect([403, 404]).toContain(r.status);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.carol}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${await memberVersion(ids.carol!)}"` },
      )
      .expect(200);
    const ok = await intake(
      ids.co,
      { source: 'folder', entries: [entry('x/SKILL.md', skillMd('Back Again'))], ...company },
      carol,
    );
    expect(ok.status).toBe(201);
  });
});
