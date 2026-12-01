import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, TaskDetail, VersionDeprecation } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import {
  compareApiRead,
  startNative,
  stopNative,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { ordersV1, seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Migration completion before retirement (ADR-0077) against real PostgreSQL and Keycloak.
 * alice owner (deprecates, retires), dave member (consumer teams), carol auditor (read only),
 * bob another tenant.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
let alice: ApiClient;
let carol: ApiClient;
let dave: ApiClient;
let bob: ApiClient;
let p: Portfolio;
let h: Record<string, string>;
const ids: Record<string, string> = {};

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const ok = async <T>(r: Promise<{ status: number; body: T }>, status: number) => {
  const res = await r;
  if (res.status !== status) throw new Error(`${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};
const deprecation = async () =>
  VersionDeprecation.parse(
    await compareApiRead(
      migrated.get(alice)!,
      alice,
      `/v1/interface-versions/${p.ordersV1}/migrations`,
      h,
    ),
  );
const migrationOf = async (app: string) =>
  (await deprecation()).migrations.find((m) => m.consumerApplicationId === app)!;
const accept = async (taskId: string) => {
  for (const s of ['ready', 'running', 'in_review'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1 AND state <> $2`, [taskId, s]);
  const d = TaskDetail.parse((await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body);
  const aliceId = (await alice.get('/v1/me').expect(200)).body.id as string;
  await (d.task.createdBy === aliceId ? dave : alice)
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to: 'accepted', reason: 'migration reviewed' },
      ifm(d.task.version),
    )
    .expect(200);
};
const pin = (app: string, versionId: string) =>
  alice
    .post(
      `/v1/applications/${app}/dependencies`,
      { interfaceVersionId: versionId, environment: 'staging' },
      h,
    )
    .expect(201);
const migratedBody = (app: string, overrides: Record<string, unknown> = {}, ev = {}) => ({
  outcome: 'migrated',
  consumerApplicationId: app,
  environment: 'staging',
  replacementVersionId: ids.v2,
  reason: 'Moved to 2.0.0',
  evidence: {
    environment: 'staging',
    result: 'passed',
    origin: 'github-actions',
    artifactUri: 'https://ci.example/runs/42',
    contentSha256: `sha256:${'a'.repeat(64)}`,
    summary: { suite: 'consumer-contract' },
    ...ev,
  },
  ...overrides,
});
const complete = (who: ApiClient, migrationId: string, body: unknown, version: number) =>
  migrated.get(who)!.post(`/v1/consumer-migrations/${migrationId}/complete`, body, ifm(version));
const completions = async (migrationId: string) =>
  Number(
    (
      await db.su.query(
        `SELECT count(*) AS n FROM consumer_migration_completions WHERE consumer_migration_id = $1`,
        [migrationId],
      )
    ).rows[0].n,
  );
const edgeRetired = async (edgeId: string) =>
  (await db.su.query(`SELECT retired_at FROM dependency_edges WHERE id = $1`, [edgeId])).rows[0]
    .retired_at as Date | null;

/** Each version adds a path to the previous one, so publication stays compatible. */
const contract = ordersV1() as { paths: Record<string, unknown> };
async function version(semver: string) {
  const c = contract;
  c.paths[`/v${semver.replace(/\./g, '_')}`] = {
    get: { responses: { '200': { description: 'ok' } } },
  };
  return (
    await ok(
      alice.post(
        `/v1/interfaces/${p.ordersInterface}/versions`,
        { semanticVersion: semver, environments: ['staging'], requiredScopes: [], contract: c },
        h,
      ),
      201,
    )
  ).id as string;
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  migrated.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  carol = await api.as('carol@alpha.test');
  migrated.set(carol, client(native.publicUrl, 'carol@alpha.test'));
  dave = await api.as('dave@alpha.test');
  migrated.set(dave, client(native.publicUrl, 'dave@alpha.test'));
  bob = await api.as('bob@beta.test');
  migrated.set(bob, client(native.publicUrl, 'bob@beta.test'));
  const tenant = await createTenant(alice, 'completion-tenant');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const product = (
    await ok(
      alice.post(`/v1/companies/${p.company}/products`, { slug: 'finance', name: 'Finance' }, h),
      201,
    )
  ).id;
  for (const slug of ['billing', 'reports']) {
    const project = (
      await ok(alice.post(`/v1/companies/${p.company}/projects`, { slug, name: slug }, h), 201)
    ).id;
    ids[slug] = (
      await ok(
        alice.post(
          `/v1/companies/${p.company}/applications`,
          { slug, name: `${slug} service`, productId: product, owningProjectId: project },
          h,
        ),
        201,
      )
    ).id;
  }
  ids.analytics = p.analyticsApp;
  for (const app of [ids.analytics!, ids.billing!, ids.reports!]) await pin(app, p.ordersV1);
  ids.v15 = await version('1.5.0');
  ids.v2 = await version('2.0.0');
  const v = await deprecation();
  await migrated
    .get(alice)!
    .post(
      `/v1/interface-versions/${p.ordersV1}/deprecate`,
      {
        sunsetDate: new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10),
        replacementVersionId: ids.v2,
        reason: '2.0 supersedes',
      },
      ifm(v.lifecycleVersion),
    )
    .expect(200);
});
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('migration completion (ADR-0077)', () => {
  it('progress no longer closes a migration; closing needs the completion form', async () => {
    const m = await migrationOf(ids.analytics!);
    expect(m.status).toBe('pending');
    await migrated
      .get(dave)!
      .post(
        `/v1/consumer-migrations/${m.id}/status`,
        { status: 'migrated', reason: 'done' },
        ifm(m.version),
      )
      .expect(400);
  });

  it('refuses other tenants, read-only roles and stale versions', async () => {
    const m = await migrationOf(ids.analytics!);
    const body = migratedBody(ids.analytics!);
    await complete(bob, m.id, body, m.version).expect(404);
    await complete(carol, m.id, body, m.version).expect(403);
    await complete(dave, m.id, body, m.version + 1).expect(412);
    await complete(dave, randomUUID(), body, 1).expect(404);
    await dave
      .post(`/v1/consumer-migrations/${m.id}/complete`, body, h)
      .expect((r) => expect([400, 428]).toContain(r.status));
  });

  it('binds the consumer, the environment and evidence from that environment', async () => {
    const m = await migrationOf(ids.analytics!);
    const wrongConsumer = await complete(dave, m.id, migratedBody(ids.billing!), m.version).expect(
      400,
    );
    expect(wrongConsumer.body.errors[0].path).toBe('consumerApplicationId');
    const wrongEnv = await complete(
      dave,
      m.id,
      migratedBody(ids.analytics!, { environment: 'production' }),
      m.version,
    ).expect(400);
    expect(wrongEnv.body.errors[0].path).toBe('environment');
    const wrongEvidence = await complete(
      dave,
      m.id,
      migratedBody(ids.analytics!, {}, { environment: 'production' }),
      m.version,
    ).expect(400);
    expect(wrongEvidence.body.errors[0].path).toBe('evidence.environment');
    expect(wrongEvidence.body.detail).toMatch(/taken in production.*in staging/);
    // Evidence must cite where it can be inspected.
    await complete(
      dave,
      m.id,
      migratedBody(ids.analytics!, {}, { artifactUri: 'javascript:alert(1)' }),
      m.version,
    ).expect(400);
    expect(await completions(m.id)).toBe(0);
  });

  it('needs accepted work, a live pin on an active replacement and passing tests', async () => {
    const m = await migrationOf(ids.analytics!);
    const body = migratedBody(ids.analytics!);
    expect((await complete(dave, m.id, body, m.version).expect(409)).body.detail).toMatch(
      /must be accepted/,
    );
    await accept(m.migrationTaskId);
    // No pin on the replacement yet.
    expect((await complete(dave, m.id, body, m.version).expect(409)).body.detail).toMatch(
      /does not depend on .* 2\.0\.0 in staging/,
    );
    // Not another version of this interface.
    for (const replacementVersionId of [p.ordersV1, randomUUID()])
      expect(
        (
          await complete(
            dave,
            m.id,
            migratedBody(ids.analytics!, { replacementVersionId }),
            m.version,
          ).expect(400)
        ).body.errors[0].path,
      ).toBe('replacementVersionId');
    // An obsolete replacement: pinned, but deprecated.
    await pin(ids.analytics!, ids.v15!);
    const v15 = VersionDeprecation.parse(
      await compareApiRead(
        migrated.get(alice)!,
        alice,
        `/v1/interface-versions/${ids.v15}/migrations`,
        h,
      ),
    );
    await migrated
      .get(alice)!
      .post(
        `/v1/interface-versions/${ids.v15}/deprecate`,
        {
          sunsetDate: new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10),
          replacementVersionId: ids.v2,
          reason: '1.5 is short-lived',
        },
        ifm(v15.lifecycleVersion),
      )
      .expect(200);
    const obsolete = await complete(
      dave,
      m.id,
      migratedBody(ids.analytics!, { replacementVersionId: ids.v15 }),
      m.version,
    ).expect(409);
    expect(obsolete.body.detail).toMatch(/1\.5\.0 is deprecated/);
    await pin(ids.analytics!, ids.v2!);
    expect(
      (
        await complete(
          dave,
          m.id,
          migratedBody(ids.analytics!, {}, { result: 'failed' }),
          m.version,
        ).expect(409)
      ).body.detail,
    ).toMatch(/passing tests only/);
    // Nothing was recorded by any refusal.
    expect(await completions(m.id)).toBe(0);
    expect(await edgeRetired(m.edgeId)).toBeNull();
    const ev = await db.su.query(
      `SELECT count(*)::int AS n FROM evidence_records WHERE subject_type = 'dependency_edge' AND subject_id = $1 AND evidence_type IN ('consumer_test','verification')`,
      [m.edgeId],
    );
    expect(ev.rows[0].n).toBe(0);
  });

  it('completes onto the pin, retires the old edge and cites the evidence in one step', async () => {
    const m = await migrationOf(ids.analytics!);
    const res = await complete(dave, m.id, migratedBody(ids.analytics!), m.version).expect(200);
    expect(res.headers.etag).toBe(`"${m.version + 1}"`);
    const d = VersionDeprecation.parse(res.body);
    const done = d.migrations.find((x) => x.id === m.id)!;
    expect(done).toMatchObject({ status: 'migrated', statusReason: 'Moved to 2.0.0' });
    expect(done.completion).toMatchObject({
      outcome: 'migrated',
      environment: 'staging',
      replacementVersionId: ids.v2,
      replacementSemanticVersion: '2.0.0',
      evidenceType: 'consumer_test',
      evidenceOrigin: 'github-actions',
      evidenceArtifactUri: 'https://ci.example/runs/42',
    });
    expect(d.unmigratedConsumerApplicationIds).toEqual([ids.billing, ids.reports].sort());
    expect(await edgeRetired(m.edgeId)).not.toBeNull();
    const ev = await db.su.query(
      `SELECT evidence_type, subject_type, subject_id, summary FROM evidence_records WHERE id = $1`,
      [done.completion!.evidenceId],
    );
    expect(ev.rows[0]).toMatchObject({
      evidence_type: 'consumer_test',
      subject_type: 'dependency_edge',
      subject_id: m.edgeId,
    });
    expect(ev.rows[0].summary).toMatchObject({
      outcome: 'migrated',
      result: 'passed',
      environment: 'staging',
      replacementVersionId: ids.v2,
      suite: 'consumer-contract',
    });
    const pinRow = await db.su.query(
      `SELECT interface_version_id, retired_at FROM dependency_edges WHERE id = $1`,
      [done.completion!.replacementEdgeId],
    );
    expect(pinRow.rows[0]).toMatchObject({ interface_version_id: ids.v2, retired_at: null });
    const audit = await db.su.query(
      `SELECT action FROM audit_events WHERE resource_id = $1 AND action LIKE 'consumer_migration.%'`,
      [m.id],
    );
    expect(audit.rows.map((r) => r.action)).toContain('consumer_migration.migrated');
    await complete(dave, m.id, migratedBody(ids.analytics!), done.version).expect(409);
  });

  it('a consumer that stopped using the interface closes as removed with cited evidence', async () => {
    const m = await migrationOf(ids.reports!);
    await accept(m.migrationTaskId);
    const removed = {
      outcome: 'removed',
      consumerApplicationId: ids.reports,
      environment: 'staging',
      reason: 'Reports dropped the order lookup',
      evidence: {
        environment: 'staging',
        origin: 'pull-request',
        artifactUri: 'https://git.example/reports/pull/7',
      },
    };
    // Removal cites evidence; a removed outcome takes no replacement.
    await complete(
      dave,
      m.id,
      { ...removed, evidence: { environment: 'staging', origin: 'x' } },
      m.version,
    ).expect(400);
    await complete(dave, m.id, { ...removed, replacementVersionId: ids.v2 }, m.version).expect(400);
    // A consumer that still pins the interface did not stop using it.
    const billing = await migrationOf(ids.billing!);
    await accept(billing.migrationTaskId);
    await pin(ids.billing!, ids.v2!);
    expect(
      (
        await complete(
          dave,
          billing.id,
          { ...removed, consumerApplicationId: ids.billing },
          billing.version,
        ).expect(409)
      ).body.detail,
    ).toMatch(/still depends on .* 2\.0\.0 in staging; complete it as migrated/);
    const d = VersionDeprecation.parse(
      (await complete(dave, m.id, removed, m.version).expect(200)).body,
    );
    const done = d.migrations.find((x) => x.id === m.id)!;
    expect(done.status).toBe('removed');
    expect(done.completion).toMatchObject({
      outcome: 'removed',
      replacementVersionId: null,
      replacementEdgeId: null,
      evidenceType: 'verification',
      evidenceArtifactUri: 'https://git.example/reports/pull/7',
    });
    expect(d.unmigratedConsumerApplicationIds).toEqual([ids.billing]);
    expect(await edgeRetired(m.edgeId)).not.toBeNull();
  });

  it('concurrent completions and retirement serialize: one completion, retirement counts it', async () => {
    const billing = await migrationOf(ids.billing!);
    const d = await deprecation();
    const body = migratedBody(ids.billing!);
    const [c1, c2, r] = await Promise.all([
      complete(dave, billing.id, body, billing.version),
      complete(alice, billing.id, body, billing.version),
      migrated
        .get(alice)!
        .post(
          `/v1/interface-versions/${p.ordersV1}/retire`,
          { reason: 'sunset reached' },
          ifm(d.lifecycleVersion),
        ),
    ]);
    const codes = [c1.status, c2.status].sort();
    expect(codes[0]).toBe(200);
    expect([409, 412]).toContain(codes[1]);
    expect(await completions(billing.id)).toBe(1);
    // Retirement either waited for the completion (and saw every consumer done) or ran first
    // and was refused because billing had not migrated. Never retired with billing pending.
    expect([200, 409]).toContain(r.status);
    if (r.status === 409) {
      expect(r.body.detail).toMatch(/1 consumer\(s\) have not migrated/);
      await migrated
        .get(alice)!
        .post(
          `/v1/interface-versions/${p.ordersV1}/retire`,
          { reason: 'sunset reached' },
          ifm(d.lifecycleVersion),
        )
        .expect(200);
    }
    const after = await deprecation();
    expect(after.lifecycle).toBe('retired');
    expect(after.migrations.map((m) => m.status).sort()).toEqual([
      'migrated',
      'migrated',
      'removed',
    ]);
    const audit = await db.su.query(
      `SELECT event_metadata->'unmigratedConsumerApplicationIds' AS left FROM audit_events WHERE action = 'interface_version.retired' AND resource_id = $1`,
      [p.ordersV1],
    );
    expect(audit.rows).toEqual([{ left: [] }]);
    // A retired version's migrations are closed.
    const m = after.migrations.find((x) => x.consumerApplicationId === ids.billing)!;
    expect((await complete(dave, m.id, body, m.version).expect(409)).body.detail).toMatch(
      /retired/,
    );
  });
});
