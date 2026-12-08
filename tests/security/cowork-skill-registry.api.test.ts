import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, MemberList, SkillRegistryIntake } from '@aicos/contracts';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { FILE, sha, skillMd, zip } from '../support/skill-intake.js';
import {
  startSkillRegistryStandIn,
  type SkillRegistryStandIn,
} from '../support/skill-registry-stand-in.js';

/**
 * Cowork 25 — who may search a public skill registry, import a version and read its provenance
 * (ADR-0234), and that no unqualified registry is ever reached. Real PostgreSQL (RLS), real
 * Keycloak tokens, a loopback stand-in that records every request.
 */
let db: TestDatabase;
let api: RustTestApi;
let reg: SkillRegistryStandIn;
let alice: ApiClient; // owner
let carol: ApiClient; // member
let dave: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const BYTES = zip([['SKILL.md', FILE, skillMd('Secure Notes')]]);
const want = { package: 'secure-notes', version: '1.0.0', downloadDigest: sha(BYTES) };

const routes = (co: string, intake = randomUUID()) => ({
  search: `/v1/companies/${co}/skill-registry/search?q=notes`,
  versions: `/v1/companies/${co}/skill-registry/versions?package=secure-notes`,
  intakes: `/v1/companies/${co}/skill-registry/intakes`,
  intake: `/v1/companies/${co}/skill-registry/intakes/${intake}`,
});
const importAs = (who: ApiClient, co: string, headers = h, b: object = want) =>
  who.post(`/v1/companies/${co}/skill-registry/intakes`, b, {
    ...headers,
    'Idempotency-Key': randomUUID(),
  });
const install = (who: ApiClient, co: string, r: SkillRegistryIntake, key = randomUUID()) =>
  who.post(
    `/v1/companies/${co}/skill-intakes/${r.intake.id}/installations`,
    {
      items: r.intake.items.map((x) => ({
        itemId: x.id,
        packageDigest: x.packageDigest,
        priorRevision: x.priorRevision,
      })),
    },
    { ...h, 'Idempotency-Key': key },
  );
const memberVersion = async (userId: string) =>
  MemberList.parse((await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body).items.find(
    (m) => m.userId === userId,
  )!.version;

beforeAll(async () => {
  db = await createTestDatabase();
  reg = await startSkillRegistryStandIn([
    {
      package: 'secure-notes',
      name: 'Secure Notes',
      publisher: 'Example Labs',
      versions: [{ version: '1.0.0', bytes: BYTES }],
    },
  ]);
  api = await startRustApi(db, { env: { SKILL_REGISTRY_URL: reg.url } });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'registry-sec');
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
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id;
  const co = async (slug: string, who = alice, t = tenant) =>
    (await who.post(`/v1/tenants/${t}/companies`, { slug, name: slug }).expect(201)).body
      .id as string;
  ids.co = await co('reg-main');
  ids.other = await co('reg-other');
  ids.bobTenant = await createTenant(bob, 'registry-sec-b');
  bh = { 'X-Tenant-Id': ids.bobTenant };
  ids.bobCo = await co('bco', bob, ids.bobTenant);
  const a = await importAs(alice, ids.co);
  expect(a.status, JSON.stringify(a.body)).toBe(201);
  ids.aliceIntake = SkillRegistryIntake.parse(a.body).intake.id;
}, 120_000);

afterAll(async () => {
  await api?.close();
  await reg?.close();
  await db?.drop();
});

describe('skill registry authority', () => {
  it('requires authentication on every route', async () => {
    const r = routes(ids.co, ids.aliceIntake);
    await api.anon.get(r.search).set(h).expect(401);
    await api.anon.get(r.versions).set(h).expect(401);
    await api.anon.get(r.intake).set(h).expect(401);
    await api.anon
      .post(r.intakes)
      .set({ ...h, 'Idempotency-Key': randomUUID() })
      .send(want)
      .expect(401);
  });

  it('requires an Idempotency-Key and strict, bounded input', async () => {
    const r = routes(ids.co);
    await alice.post(r.intakes, want, h).expect(400);
    for (const b of [
      { ...want, extra: 1 },
      { ...want, tenantId: tenant },
      { ...want, package: '../etc' },
      { ...want, package: 'a..b' },
      { ...want, version: '1.0/../x' },
      { ...want, downloadDigest: 'sha256:abc' },
      { package: 'secure-notes', version: '1.0.0' },
    ]) {
      const res = await importAs(alice, ids.co, h, b);
      expect([res.status, res.body.code], JSON.stringify(b)).toEqual([400, 'validation_failed']);
    }
    for (const q of ['', 'x', 'a'.repeat(101), 'pdf%0Aforms', 'pdf&tenant=1'])
      expect(
        (await alice.get(`/v1/companies/${ids.co}/skill-registry/search?q=${q}`, h)).status,
        q,
      ).toBe(400);
    expect(
      (await alice.get(`/v1/companies/${ids.co}/skill-registry/versions?package=Bad/Name`, h))
        .status,
    ).toBe(400);
  });

  it('an auditor reads nothing from the registry and imports nothing', async () => {
    const r = routes(ids.co, ids.aliceIntake);
    const before = reg.requests.length;
    expect((await dave.get(r.search, h)).status).toBe(403);
    expect((await dave.get(r.versions, h)).status).toBe(403);
    expect((await importAs(dave, ids.co)).status).toBe(403);
    // Intakes are private: the auditor cannot read the owner's.
    expect((await dave.get(r.intake, h)).status).toBe(404);
    expect(reg.requests.length).toBe(before);
  });

  it('a member reads only their own registry intakes; an owner reviews every one', async () => {
    expect((await carol.get(routes(ids.co, ids.aliceIntake).intake, h)).status).toBe(404);
    const c = await importAs(carol, ids.co);
    expect(c.status).toBe(201);
    const mine = SkillRegistryIntake.parse(c.body);
    ids.carolIntake = mine.intake.id;
    const seen = SkillRegistryIntake.parse(
      (await alice.get(routes(ids.co, mine.intake.id).intake, h).expect(200)).body,
    );
    expect(seen.provenance.createdBy).toEqual({ id: ids.carol, you: false });
  });

  it('another tenant, the wrong company or a direct URL find nothing', async () => {
    const before = reg.requests.length;
    // Bob, in his own tenant, naming Alice's company.
    for (const path of Object.values(routes(ids.co, ids.aliceIntake)).filter(
      (p) => !p.endsWith('/intakes'),
    ))
      expect((await bob.get(path, bh)).status).toBe(404);
    expect((await importAs(bob, ids.co, bh)).status).toBe(404);
    // Bob with Alice's tenant header is no member there (the tenant is not disclosed).
    expect([403, 404]).toContain((await bob.get(routes(ids.co).search, h)).status);
    expect([403, 404]).toContain((await importAs(bob, ids.co)).status);
    expect(reg.requests.length).toBe(before);
    // Same tenant, another company: the intake is not there.
    expect((await alice.get(routes(ids.other, ids.aliceIntake).intake, h)).status).toBe(404);
    // An id that is no intake.
    expect((await alice.get(routes(ids.co, randomUUID()).intake, h)).status).toBe(404);
    // Row security: as Bob's runtime context, Alice's provenance does not exist.
    const seen = await asRuntime(
      db.runtimeUrl,
      { userId: (await bob.get('/v1/me').expect(200)).body.id, tenantId: ids.bobTenant },
      (c) => c.query('SELECT count(*)::int AS n FROM skill_registry_provenance'),
    );
    expect(seen.rows[0]!.n).toBe(0);
    expect(
      (await db.su.query('SELECT count(*)::int AS n FROM skill_registry_provenance')).rows[0]!.n,
    ).toBeGreaterThan(0);
  });

  it('concurrent confirmations install the reviewed digest once', async () => {
    const r = SkillRegistryIntake.parse(
      (await alice.get(routes(ids.co, ids.aliceIntake).intake, h).expect(200)).body,
    );
    const [x, y] = await Promise.all([install(alice, ids.co, r), install(alice, ids.co, r)]);
    expect([x.status, y.status].sort()).toEqual([201, 409]);
  });

  it('authority is rechecked between review and effect: a demoted or suspended member cannot install', async () => {
    const mine = SkillRegistryIntake.parse(
      (await carol.get(routes(ids.co, ids.carolIntake).intake, h).expect(200)).body,
    );
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.carol}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await memberVersion(ids.carol!)}"` },
      )
      .expect(200);
    const before = reg.requests.length;
    for (const res of [
      await install(carol, ids.co, mine),
      await carol.get(routes(ids.co).search, h),
      await importAs(carol, ids.co),
      await carol.get(routes(ids.co, ids.carolIntake).intake, h),
    ])
      expect([403, 404]).toContain(res.status);
    expect(reg.requests.length).toBe(before);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.carol}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${await memberVersion(ids.carol!)}"` },
      )
      .expect(200);
    expect((await install(carol, ids.co, mine)).status).toBe(201);
  });
});

describe('unqualified registries are never reached', () => {
  it('a non-loopback registry URL, or loopback disallowed, leaves the registry unavailable', async () => {
    for (const env of [
      { SKILL_REGISTRY_URL: 'https://registry.example.com' },
      { SKILL_REGISTRY_URL: reg.url, ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'false' },
      { SKILL_REGISTRY_URL: `${reg.url}/?token=x` },
      {},
    ]) {
      const other = await startRustApi(db, { env });
      try {
        const a = await other.as('alice@alpha.test');
        const before = reg.requests.length;
        const s = await a.get(routes(ids.co).search, h);
        const i = await a.post(routes(ids.co).intakes, want, {
          ...h,
          'Idempotency-Key': randomUUID(),
        });
        expect([s.status, s.body.code], JSON.stringify(env)).toEqual([
          503,
          'skill_registry_unavailable',
        ]);
        expect([i.status, i.body.code]).toEqual([503, 'skill_registry_unavailable']);
        expect(reg.requests.length).toBe(before);
      } finally {
        await other.close();
      }
    }
  }, 120_000);
});
