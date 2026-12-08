import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvitationCreated,
  SkillInstallReceipt,
  SkillIntakeInstallReceipt,
  SkillIntakeItemDetail,
  SkillRegistryIntake,
  SkillRegistryPackage,
  SkillRegistrySearch,
} from '@aicos/contracts';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { EXEC, FILE, sha, skillMd, zip } from '../support/skill-intake.js';
import {
  startSkillRegistryStandIn,
  type SkillRegistryStandIn,
} from '../support/skill-registry-stand-in.js';

/**
 * Cowork 25 — import a digest-pinned public skill through local review (ADR-0234). Real Keycloak
 * principals, PostgreSQL as app_runtime, the Rust API and a loopback registry stand-in that
 * records every request it receives. Search and listing send only the explicit terms or locator;
 * an import verifies the downloaded bytes against the listed and reviewed digest and stages a 06b
 * intake; installation is 06b's selection of the local digest, exactly once; changed upstream
 * bytes need a fresh review.
 */
let db: TestDatabase;
let api: RustTestApi;
let reg: SkillRegistryStandIn;
let alice: ApiClient; // owner
let carol: ApiClient; // member
let tenant: string;
let co: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};

const pkgZip = (name: string, extra = '') => zip([['SKILL.md', FILE, skillMd(name, { extra })]]);
const PDF_V1 = pkgZip('PDF Forms');
const PDF_V2 = pkgZip('PDF Forms', 'version: 2.0.0\n');
const NOTES = pkgZip('Registry Notes');

const search = (q: string, who = alice) =>
  who.get(`/v1/companies/${co}/skill-registry/search?q=${encodeURIComponent(q)}`, h);
const versions = async (pkg: string, who = alice) =>
  SkillRegistryPackage.parse(
    (
      await who
        .get(`/v1/companies/${co}/skill-registry/versions?package=${encodeURIComponent(pkg)}`, h)
        .expect(200)
    ).body,
  );
const importVersion = (
  b: { package: string; version: string; downloadDigest: string },
  who = alice,
  key = randomUUID(),
) =>
  who.post(`/v1/companies/${co}/skill-registry/intakes`, b, {
    ...h,
    'Idempotency-Key': key,
  });
const imported = async (pkg: string, version: string, who = alice) => {
  const listing = await versions(pkg, who);
  const v = listing.versions.find((x) => x.version === version)!;
  const r = await importVersion({ package: pkg, version, downloadDigest: v.upstreamDigest }, who);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return SkillRegistryIntake.parse(r.body);
};
const install = (r: { intake: SkillRegistryIntake['intake'] }, who = alice, key = randomUUID()) =>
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
const archiveRequests = (pkg: string) =>
  reg.requests.filter((r) => r.url.startsWith(`/v1/skills/${pkg}/`) && r.url.endsWith('/archive'))
    .length;
const count = async (sql: string) => (await db.su.query<{ n: number }>(sql)).rows[0]!.n;

beforeAll(async () => {
  db = await createTestDatabase();
  reg = await startSkillRegistryStandIn([
    {
      package: 'pdf-forms',
      name: 'PDF Forms',
      description: 'Fill PDF forms',
      publisher: 'Example Labs',
      versions: [
        { version: '1.0.0', bytes: PDF_V1 },
        { version: '2.0.0', bytes: PDF_V2 },
        { version: '0.9.0', bytes: PDF_V1, yanked: true },
      ],
      reputation: { value: 4.5, source: 'Stand-in stars', observedAt: '2026-12-01T00:00:00Z' },
    },
    {
      package: 'registry-notes',
      name: 'Registry Notes',
      publisher: 'Notes Co',
      versions: [{ version: '1.0.0', bytes: NOTES }],
    },
    {
      package: 'broken',
      name: 'Broken',
      publisher: 'X',
      versions: [
        { version: '1.0.0', bytes: Buffer.from('not a zip at all') },
        {
          version: '2.0.0',
          bytes: zip([
            ['a/SKILL.md', FILE, skillMd('A')],
            ['b/SKILL.md', FILE, skillMd('B')],
          ]),
        },
        {
          version: '3.0.0',
          bytes: zip([
            ['SKILL.md', FILE, skillMd('Runner')],
            ['run.sh', EXEC, '#!/bin/sh\necho hi\n'],
          ]),
        },
        { version: '4.0.0', bytes: Buffer.alloc(600 * 1024, 1) },
      ],
    },
  ]);
  api = await startRustApi(db, { env: { SKILL_REGISTRY_URL: reg.url } });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  tenant = await createTenant(alice, 'skill-registry');
  h = { 'X-Tenant-Id': tenant };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  ids.carol = (await carol.get('/v1/me').expect(200)).body.id;
  co = (
    await alice.post(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' }).expect(201)
  ).body.id;
}, 120_000);

afterAll(async () => {
  await api?.close();
  await reg?.close();
  await db?.drop();
});

describe('Cowork 25 registry search and versions', () => {
  it('searches by the explicit terms only and keeps only well-formed skill packages', async () => {
    reg.extraResults.push(
      { kind: 'plugin', package: 'not-a-skill', name: 'X', publisher: 'Y', latestVersion: '1.0.0' },
      { package: '../escape', name: 'Bad', publisher: 'Y', latestVersion: '1.0.0' },
      { package: 'no-version', name: 'Missing', publisher: 'Y' },
    );
    const before = reg.requests.length;
    const r = SkillRegistrySearch.parse((await search('pdf forms').expect(200)).body);
    reg.extraResults.length = 0;
    expect(r.registry).toMatchObject({ id: 'stand-in', qualification: 'standIn' });
    expect(r.query).toBe('pdf forms');
    expect(r.results.map((x) => x.package)).toEqual(['pdf-forms']);
    expect(r.results[0]).toMatchObject({ publisherClaim: 'Example Labs', latestVersion: '0.9.0' });
    expect(r.omitted).toBe(3);
    const sent = reg.requests.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: 'GET', url: '/v1/skills?q=pdf+forms', body: '' });
  });

  it('lists versions with the upstream digest claim, reputation with its source, or none', async () => {
    const pdf = await versions('pdf-forms');
    expect(pdf.reputation).toEqual({
      state: 'available',
      value: 4.5,
      source: 'Stand-in stars',
      observedAt: '2026-12-01T00:00:00.000Z',
    });
    expect(pdf.publisherClaim).toBe('Example Labs');
    const v1 = pdf.versions.find((v) => v.version === '1.0.0')!;
    expect(v1).toMatchObject({
      upstreamDigest: sha(PDF_V1),
      bytes: PDF_V1.length,
      yanked: false,
      tooLarge: false,
      localObservation: null,
    });
    expect(pdf.versions.find((v) => v.version === '0.9.0')!.yanked).toBe(true);
    const notes = await versions('registry-notes');
    expect(notes.reputation).toEqual({ state: 'unavailable' });
    expect((await versions('broken')).versions.find((v) => v.version === '4.0.0')!.tooLarge).toBe(
      true,
    );
    const missing = await alice.get(
      `/v1/companies/${co}/skill-registry/versions?package=nothing-here`,
      h,
    );
    expect(missing.status).toBe(404);
  });
});

describe('Cowork 25 import through local review', () => {
  it('verifies real bytes, stages a reviewable intake with provenance, installs the reviewed digest once', async () => {
    const r = await imported('pdf-forms', '1.0.0');
    ids.pdfIntake = r.intake.id;
    expect(r.provenance).toMatchObject({
      registry: { id: 'stand-in', origin: reg.url },
      package: 'pdf-forms',
      version: '1.0.0',
      publisherClaim: 'Example Labs',
      upstreamDigest: sha(PDF_V1),
      downloadDigest: sha(PDF_V1),
      downloadBytes: PDF_V1.length,
      reputation: { state: 'available', source: 'Stand-in stars' },
      createdBy: { id: ids.alice, you: true },
    });
    expect(r.upstream).toEqual({ latestDigest: sha(PDF_V1), changed: false });
    expect(r.intake).toMatchObject({
      source: 'registry',
      publisher: { kind: 'thirdParty', name: 'Example Labs' },
      sourceRef: 'registry:stand-in/pdf-forms@1.0.0',
    });
    const item = r.intake.items[0]!;
    expect(item.disposition).toBe('accepted');
    // The local normalized package digest is not the archive digest.
    expect(r.provenance.packageDigest).toBe(item.packageDigest);
    expect(item.packageDigest).not.toBe(sha(PDF_V1));
    // The existing 06b file tree and manifest review.
    const detail = SkillIntakeItemDetail.parse(
      (
        await alice
          .get(`/v1/companies/${co}/skill-intakes/${r.intake.id}/items/${item.id}`, h)
          .expect(200)
      ).body,
    );
    expect(detail.files.map((f) => f.path)).toEqual(['SKILL.md']);
    expect(detail.files[0]!.content).toContain('Follow the PDF Forms checklist.');
    // Nothing is installed (or even drafted) by importing.
    await alice.get(`/v1/companies/${co}/skills/pdf-forms`, h).expect(404);
    expect(await count(`SELECT count(*)::int AS n FROM skill_versions`)).toBe(0);

    // Install exactly once; a lost acknowledgement replays the same receipt.
    const key = randomUUID();
    const first = await install(r, alice, key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const receipt = SkillIntakeInstallReceipt.parse(first.body);
    expect(receipt.approved).toBe(true);
    expect(receipt.items[0]!.version.packageDigest).toBe(item.packageDigest);
    const replay = await install(r, alice, key);
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    const again = await install(r);
    expect([again.status, again.body.code]).toEqual([409, 'conflict']);
    expect(
      await count(
        `SELECT count(*)::int AS n FROM skill_intake_selections WHERE intake_id = '${r.intake.id}'`,
      ),
    ).toBe(1);
    // The registry was only read.
    expect(reg.requests.every((q) => q.method === 'GET' && q.body === '')).toBe(true);
  });

  it('a duplicate import of the same staged bytes is that intake, without downloading again', async () => {
    const before = archiveRequests('pdf-forms');
    const r = await importVersion({
      package: 'pdf-forms',
      version: '1.0.0',
      downloadDigest: sha(PDF_V1),
    });
    expect(r.status).toBe(200);
    expect(SkillRegistryIntake.parse(r.body).intake.id).toBe(ids.pdfIntake);
    expect(archiveRequests('pdf-forms')).toBe(before);
    // Same key, same body: the same answer, no work.
    const key = randomUUID();
    const a = await importVersion(
      { package: 'pdf-forms', version: '1.0.0', downloadDigest: sha(PDF_V1) },
      alice,
      key,
    );
    const b = await importVersion(
      { package: 'pdf-forms', version: '1.0.0', downloadDigest: sha(PDF_V1) },
      alice,
      key,
    );
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(b.body).toEqual(a.body);
    // Same key, other body: refused.
    const reuse = await importVersion(
      { package: 'pdf-forms', version: '2.0.0', downloadDigest: sha(PDF_V2) },
      alice,
      key,
    );
    expect([reuse.status, reuse.body.code]).toEqual([422, 'idempotency_key_reuse']);
  });

  it('changed upstream bytes need a fresh review: the old review neither imports nor installs', async () => {
    const old = await imported('registry-notes', '1.0.0');
    const republished = pkgZip('Registry Notes', 'description: Changed upstream.\n');
    reg.republish('registry-notes', '1.0.0', republished);
    // The reviewed listing digest is no longer what the registry lists.
    const stale = await importVersion({
      package: 'registry-notes',
      version: '1.0.0',
      downloadDigest: sha(NOTES),
    });
    expect([stale.status, stale.body.code]).toEqual([409, 'skill_upstream_changed']);
    // Another member reviews the new bytes; the version now has other observed bytes.
    const listing = await versions('registry-notes', carol);
    expect(listing.versions[0]!.localObservation).toEqual({
      downloadDigest: sha(NOTES),
      upstreamChanged: true,
    });
    const fresh = await imported('registry-notes', '1.0.0', carol);
    expect(fresh.provenance.downloadDigest).toBe(sha(republished));
    // The first review no longer stands.
    const read = SkillRegistryIntake.parse(
      (
        await alice
          .get(`/v1/companies/${co}/skill-registry/intakes/${old.intake.id}`, h)
          .expect(200)
      ).body,
    );
    expect(read.upstream).toEqual({ latestDigest: sha(republished), changed: true });
    const refused = await install(old);
    expect([refused.status, refused.body.code]).toEqual([409, 'skill_upstream_changed']);
    expect(
      await count(
        `SELECT count(*)::int AS n FROM skill_intake_selections WHERE intake_id = '${old.intake.id}'`,
      ),
    ).toBe(0);
    // The database refuses it too (the reviewer's own runtime context, bypassing the API).
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.alice, tenantId: tenant }, (c) =>
        c.query(
          `INSERT INTO skill_intake_selections (tenant_id,company_id,intake_id,item_id,skill_key,
           version_id,package_digest,approved,selected_by)
         SELECT i.tenant_id,i.company_id,i.intake_id,i.id,i.skill_key,gen_random_uuid(),
                i.package_digest,true,$2
           FROM skill_intake_items i WHERE i.intake_id=$1`,
          [old.intake.id, ids.alice],
        ),
      ),
    ).rejects.toThrow(/skill_upstream_changed/);
  });

  it('refuses downloaded bytes that are not the listed digest, and stages nothing', async () => {
    const before = await count('SELECT count(*)::int AS n FROM skill_intakes');
    reg.serve.set('pdf-forms@2.0.0', pkgZip('PDF Forms', 'description: Swapped in transit.\n'));
    const r = await importVersion({
      package: 'pdf-forms',
      version: '2.0.0',
      downloadDigest: sha(PDF_V2),
    });
    reg.serve.delete('pdf-forms@2.0.0');
    expect([r.status, r.body.code]).toEqual([502, 'skill_registry_digest_mismatch']);
    expect(await count('SELECT count(*)::int AS n FROM skill_intakes')).toBe(before);
  });

  it('refuses malformed and multi-package archives; a package with a program is rejected per 06b', async () => {
    const listing = await versions('broken');
    const d = (v: string) => listing.versions.find((x) => x.version === v)!.upstreamDigest;
    const notZip = await importVersion({
      package: 'broken',
      version: '1.0.0',
      downloadDigest: d('1.0.0'),
    });
    expect([notZip.status, notZip.body.code]).toEqual([422, 'skill_registry_archive_invalid']);
    const two = await importVersion({
      package: 'broken',
      version: '2.0.0',
      downloadDigest: d('2.0.0'),
    });
    expect([two.status, two.body.code]).toEqual([422, 'skill_registry_archive_invalid']);
    const runner = await importVersion({
      package: 'broken',
      version: '3.0.0',
      downloadDigest: d('3.0.0'),
    });
    expect(runner.status).toBe(201);
    const r = SkillRegistryIntake.parse(runner.body);
    expect(r.intake.items[0]!.disposition).toBe('rejected');
    expect(r.intake.items[0]!.issues.map((i) => i.code)).toContain('executable');
    expect(r.provenance.packageDigest).toBeNull();
    const big = await importVersion({
      package: 'broken',
      version: '4.0.0',
      downloadDigest: d('4.0.0'),
    });
    expect([big.status, big.body.code]).toEqual([413, 'payload_too_large']);
  });

  it('refuses stale versions: withdrawn or no longer listed', async () => {
    const yanked = await importVersion({
      package: 'pdf-forms',
      version: '0.9.0',
      downloadDigest: sha(PDF_V1),
    });
    expect([yanked.status, yanked.body.code]).toEqual([409, 'skill_registry_version_unavailable']);
    const gone = await importVersion({
      package: 'pdf-forms',
      version: '7.0.0',
      downloadDigest: sha(PDF_V1),
    });
    expect([gone.status, gone.body.code]).toEqual([409, 'skill_registry_version_unavailable']);
  });

  it('follows a redirect within the registry, refuses one that leaves it', async () => {
    reg.redirects.set('/v1/skills/moved', '/v1/skills/pdf-forms');
    // Same origin: followed, then the listing must describe the requested package.
    const same = await alice.get(`/v1/companies/${co}/skill-registry/versions?package=moved`, h);
    expect([same.status, same.body.code]).toEqual([502, 'skill_registry_response_invalid']);
    reg.redirects.set('/v1/skills/pdf-forms/2.0.0/archive', 'http://attacker.invalid/x.zip');
    const away = await importVersion({
      package: 'pdf-forms',
      version: '2.0.0',
      downloadDigest: sha(PDF_V2),
    });
    reg.redirects.clear();
    expect([away.status, away.body.code]).toEqual([502, 'skill_registry_redirect_refused']);
    const before = reg.requests.length;
    reg.redirects.set('/v1/skills', 'http://169.254.169.254/latest');
    const s = await search('pdf');
    reg.redirects.clear();
    expect([s.status, s.body.code]).toEqual([502, 'skill_registry_redirect_refused']);
    expect(reg.requests.length).toBe(before + 1);
  });

  it('reports an unavailable registry distinctly', async () => {
    reg.down = true;
    const s = await search('pdf');
    const i = await importVersion({
      package: 'pdf-forms',
      version: '2.0.0',
      downloadDigest: sha(PDF_V2),
    });
    reg.down = false;
    expect([s.status, s.body.code]).toEqual([503, 'skill_registry_unavailable']);
    expect([i.status, i.body.code]).toEqual([503, 'skill_registry_unavailable']);
  });

  it('separates author and reviewer: a member drafts, an owner approves that digest', async () => {
    const r = await imported('pdf-forms', '2.0.0', carol);
    expect(r.intake.canApprove).toBe(false);
    const drafted = SkillIntakeInstallReceipt.parse((await install(r, carol).expect(201)).body);
    expect(drafted.approved).toBe(false);
    const current = (await alice.get(`/v1/companies/${co}/skills/pdf-forms`, h).expect(200)).body
      .installation;
    const review = {
      versionId: drafted.items[0]!.version.id,
      packageDigest: drafted.items[0]!.version.packageDigest,
      priorRevision: current.revision as number,
    };
    await carol.post(`/v1/companies/${co}/skills/pdf-forms/approvals`, review, h).expect(403);
    const ok = SkillInstallReceipt.parse(
      (await alice.post(`/v1/companies/${co}/skills/pdf-forms/approvals`, review, h).expect(200))
        .body,
    );
    expect(ok.installation).toMatchObject({ state: 'active', revision: 2 });
  });

  it('an expired local intake cannot be installed; importing again is the remedy', async () => {
    const r = await imported('pdf-forms', '1.0.0', carol);
    await db.su.query('BEGIN');
    await db.su.query(`SET LOCAL session_replication_role = replica`);
    await db.su.query(
      `UPDATE skill_intakes SET discard_after = now() - interval '1 minute' WHERE id = $1`,
      [r.intake.id],
    );
    await db.su.query('COMMIT');
    const read = SkillRegistryIntake.parse(
      (await carol.get(`/v1/companies/${co}/skill-registry/intakes/${r.intake.id}`, h).expect(200))
        .body,
    );
    expect(read.intake.items[0]!.disposed).toBe(true);
    const refused = await install(r, carol);
    expect([refused.status, refused.body.code]).toEqual([409, 'conflict']);
    // A new import stages the bytes again (the expired one is not reused).
    const again = await imported('pdf-forms', '1.0.0', carol);
    expect(again.intake.id).not.toBe(r.intake.id);
  });

  it('sends the registry no tenant identifiers, credentials, prompts, history or local files', async () => {
    expect(reg.requests.length).toBeGreaterThan(10);
    const secrets = [tenant, co, ids.alice!, ids.carol!, 'alpha.test', 'Acme', 'acme'];
    for (const q of reg.requests) {
      expect(q.method).toBe('GET');
      expect(q.body).toBe('');
      expect(q.headers.authorization).toBeUndefined();
      expect(q.headers.cookie).toBeUndefined();
      expect(q.headers['x-tenant-id']).toBeUndefined();
      expect(q.headers.referer).toBeUndefined();
      const u = new URL(q.url, 'http://x');
      expect(u.pathname.startsWith('/v1/skills')).toBe(true);
      expect([...u.searchParams.keys()].every((k) => k === 'q')).toBe(true);
      const text = `${q.url}\n${JSON.stringify(q.headers)}`;
      for (const s of secrets) expect(text).not.toContain(s);
    }
  });
});
