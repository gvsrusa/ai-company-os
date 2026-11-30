import { compareVerification } from '../support/deployment-verification.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ChangeRecord,
  Deployment,
  DeploymentTrace,
  DeploymentVerification,
  InvitationCreated,
  ReleaseOverviewPage,
  SignalIntake,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Post-release verification (ADR-0064): a signal or remediation change record linked to the
 * exact deployment meant to fix it, immutable post-release checks (corrections are new rows), the
 * outcome on the trace and the Portfolio release cells, and `unknown` without an observation.
 * Real PostgreSQL with RLS and Keycloak tokens; everything goes through the public API.
 */
let db: TestDatabase;
let api: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let carol: ApiClient; // auditor
let bob: ApiClient; // another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);
const dg = (c: string) => `sha256:${c.repeat(64)}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const soon = () => new Date(Date.now() + 1000).toISOString();

const verification = (id: string, as: ApiClient = alice) =>
  compareVerification(as, native.publicUrl, id, h);
const cell = async (environment: 'staging' | 'production') => {
  const page = ReleaseOverviewPage.parse(
    await compareApiRead(rustAlice, alice, `/v1/companies/${p.company}/release-overview`, h),
  );
  const live = page.items.find((i) => i.applicationId === p.commerceApp)![environment].lastSuccess;
  if (live.status !== 'known') throw new Error('no live deployment');
  return live.value;
};
const deployment = async (id: string) =>
  Deployment.parse((await alice.get(`/v1/deployments/${id}`, h).expect(200)).body);
const recordBuild = (revision: string, digest: string) =>
  alice
    .post(
      `/v1/applications/${p.commerceApp}/builds`,
      {
        repositoryId: ids.repo,
        revision,
        source: 'api',
        externalId: `pipeline-${randomUUID()}`,
        status: 'succeeded',
        startedAt: new Date(Date.now() - 60_000).toISOString(),
        finishedAt: new Date().toISOString(),
        artifacts: [{ name: 'orders', digest, kind: 'container' }],
      },
      h,
    )
    .expect(201);
/** A staging deployment through the public API, reported succeeded or failed. */
const deploy = async (revision: string, digest: string, outcome: 'succeeded' | 'failed') => {
  const d = Deployment.parse(
    (
      await alice
        .post(
          `/v1/applications/${p.commerceApp}/deployments`,
          { environment: 'staging', revision, artifactDigest: digest },
          h,
        )
        .expect(201)
    ).body,
  );
  await alice.post(`/v1/deployments/${d.id}/promote`, {}, ifm(d.version)).expect(200);
  const cur = await deployment(d.id);
  await alice.post(`/v1/deployments/${d.id}/report`, { outcome }, ifm(cur.version)).expect(200);
  return d.id;
};
const report = async (body: Record<string, unknown>) =>
  SignalIntake.parse(
    (
      await dave
        .post(
          `/v1/companies/${p.company}/signals`,
          { kind: 'incident', severity: 'high', title: 'Checkout 5xx spike', ...body },
          h,
        )
        .expect(201)
    ).body,
  ).signal;
const step = async (id: string, action: string, as: ApiClient, body: unknown = {}) => {
  const cur = ChangeRecord.parse((await alice.get(`/v1/change-records/${id}`, h).expect(200)).body);
  return ChangeRecord.parse(
    (await as.post(`/v1/change-records/${id}/${action}`, body, ifm(cur.version)).expect(200)).body,
  );
};
/** A verified low-risk remediation of a signal's task: dave writes, alice approves. */
const verifiedChange = async (taskId: string) => {
  const c = ChangeRecord.parse(
    (
      await dave
        .post(
          `/v1/tasks/${taskId}/change-records`,
          {
            summary: 'Raise the checkout connection pool to 50',
            rollbackPlan: 'Revert the pool size to 20 and redeploy',
            risk: 'low',
            verificationPlan: 'Checkout 5xx rate below 0.1% for 30 minutes',
          },
          h,
        )
        .expect(201)
    ).body,
  );
  await step(c.id, 'approve', alice);
  await step(c.id, 'implement', dave);
  return step(c.id, 'verify', dave, { summary: '5xx rate 0.02% over 30 minutes' });
};
const check = (id: string, body: Record<string, unknown>, as: ApiClient = dave) =>
  as
    .at(native.publicUrl)
    .post(
      `/v1/deployments/${id}/checks`,
      { checked: 'Checkout 5xx rate under 0.1% for 30 minutes', observedAt: soon(), ...body },
      h,
    );
const link = (id: string, body: Record<string, unknown>, as: ApiClient = dave) =>
  as.at(native.publicUrl).post(`/v1/deployments/${id}/verification-links`, body, h);

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  api = await startApi(db);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'verify-tenant');
  for (const [who, role] of [
    [dave, 'member'],
    [carol, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'verify-other');
  await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  ids.repo = (
    await db.su.query<{ id: string }>(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
       VALUES ($1,$2,$3,'local_git','acme','orders','local_git','file:///srv/git/acme/orders',$4) RETURNING id`,
      [p.tenant, p.company, p.commerceApp, ids.alice],
    )
  ).rows[0]!.id;
  await recordBuild(sha('a'), dg('a'));
  await recordBuild(sha('b'), dg('b'));
});

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('deployment verification', () => {
  it('is unknown after a succeeded deployment with no post-release observation', async () => {
    ids.first = await deploy(sha('a'), dg('a'), 'succeeded');
    const v = await verification(ids.first);
    expect(v.summary).toMatchObject({ status: 'unknown', checkId: null, observedAt: null });
    expect(v.summary.reason).toMatch(/not treated as verified/);
    expect(v.links).toEqual([]);
    expect(v.checks).toEqual([]);
    expect((await cell('staging')).verification.status).toBe('unknown');
    // The trace carries the same section.
    const t = DeploymentTrace.parse(
      (await alice.get(`/v1/deployments/${ids.first}/trace`, h).expect(200)).body,
    );
    expect(t.verification.summary.status).toBe('unknown');
  });

  it('shows unlinked signals of the application near the deployment as context only', async () => {
    const near = await report({ applicationId: p.commerceApp, environment: 'staging' });
    const otherEnv = await report({ applicationId: p.commerceApp, environment: 'production' });
    const otherApp = await report({ applicationId: p.analyticsApp, environment: 'staging' });
    ids.signal = near.id;
    ids.signalTask = near.taskId!;
    ids.prodSignal = otherEnv.id;
    ids.otherAppSignal = otherApp.id;
    const v = await verification(ids.first);
    expect(v.nearbySignals.items.map((s) => s.id)).toEqual([near.id]);
    expect(v.nearbySignals.truncated).toBe(false);
  });

  it('links a signal and its change record, then a check verifies it on the overview', async () => {
    let v = DeploymentVerification.parse(
      (await link(ids.first, { signalId: ids.signal, note: 'Pool fix' }).expect(201)).body,
    );
    expect(v.links).toHaveLength(1);
    expect(v.links[0]!.target).toMatchObject({ type: 'signal', id: ids.signal, status: 'open' });
    // Linked signals are no longer listed as nearby context.
    expect(v.nearbySignals.items.map((s) => s.id)).not.toContain(ids.signal);
    // Linking twice is a conflict.
    expect((await link(ids.first, { signalId: ids.signal }).expect(409)).body.code).toBe(
      'conflict',
    );

    const c = await verifiedChange(ids.signalTask);
    ids.change = c.id;
    v = DeploymentVerification.parse(
      (await link(ids.first, { changeRecordId: c.id }).expect(201)).body,
    );
    const linked = v.links.find((l) => l.target.type === 'change_record')!;
    if (linked.target.type !== 'change_record') throw new Error('unreachable');
    expect(linked.target.evidenceIds).toHaveLength(1);
    ids.evidence = linked.target.evidenceIds[0]!;

    v = DeploymentVerification.parse(
      (
        await check(ids.first, {
          outcome: 'verified',
          evidenceIds: [ids.evidence],
          evidenceUrls: ['https://grafana.example/d/checkout?from=now-30m'],
        }).expect(201)
      ).body,
    );
    expect(v.summary.status).toBe('verified');
    expect(v.checks[0]).toMatchObject({
      outcome: 'verified',
      evidenceIds: [ids.evidence],
      evidenceUrls: ['https://grafana.example/d/checkout?from=now-30m'],
      correctsId: null,
      correctedById: null,
    });
    ids.check = v.checks[0]!.id;
    const live = await cell('staging');
    expect(live.deploymentId).toBe(ids.first);
    expect(live.verification).toMatchObject({ status: 'verified', checkId: ids.check });

    // Linking changes nothing about incident closure: the signal is still open and closes by
    // its own rule (a verified change record with evidence).
    const s = (await alice.get(`/v1/signals/${ids.signal}`, h).expect(200)).body;
    expect(s.signal.status).toBe('open');
  });

  it('records a correction as a new row; the corrected check no longer counts', async () => {
    const v = DeploymentVerification.parse(
      (
        await check(ids.first, {
          outcome: 'failed',
          checked: 'Re-read: the dashboard was filtered to one region',
          correctsId: ids.check,
        }).expect(201)
      ).body,
    );
    expect(v.summary.status).toBe('failed');
    const old = v.checks.find((c) => c.id === ids.check)!;
    expect(old.correctedById).toEqual(expect.any(String));
    expect((await cell('staging')).verification.status).toBe('failed');
    // A check is corrected at most once; rows never change.
    expect(
      (await check(ids.first, { outcome: 'verified', correctsId: ids.check }).expect(409)).body
        .code,
    ).toBe('conflict');
    await expect(
      db.su.query(`UPDATE deployment_verifications SET outcome = 'verified' WHERE id = $1`, [
        ids.check,
      ]),
    ).rejects.toThrow();
    await expect(
      db.su.query(`DELETE FROM deployment_verification_links WHERE deployment_id = $1`, [
        ids.first,
      ]),
    ).rejects.toThrow();
  });

  it('a failed check on a fresh deployment shows failed', async () => {
    ids.second = await deploy(sha('b'), dg('b'), 'succeeded');
    expect((await cell('staging')).verification.status).toBe('unknown');
    await check(ids.second, { outcome: 'failed' }).expect(201);
    expect((await verification(ids.second)).summary.status).toBe('failed');
    expect(await cell('staging')).toMatchObject({
      deploymentId: ids.second,
      verification: { status: 'failed' },
    });
  });

  it('refuses a signal of another application or environment (422)', async () => {
    const app = await link(ids.second, { signalId: ids.otherAppSignal }).expect(422);
    expect(app.body.code).toBe('verification_out_of_scope');
    expect(app.body.detail).toMatch(/another application/);
    const env = await link(ids.second, { signalId: ids.prodSignal }).expect(422);
    expect(env.body.code).toBe('verification_out_of_scope');
    expect(env.body.detail).toMatch(/reported from production/);
    // An untriaged signal (no application) has no established scope.
    const orphan = await report({});
    expect((await link(ids.second, { signalId: orphan.id }).expect(422)).body.code).toBe(
      'verification_out_of_scope',
    );
    // The database refuses it too, whatever the API checked.
    await expect(
      db.su.query(
        `INSERT INTO deployment_verification_links (tenant_id, company_id, deployment_id, signal_id, linked_by)
         VALUES ($1,$2,$3,$4,$5)`,
        [p.tenant, p.company, ids.second, ids.prodSignal, ids.alice],
      ),
    ).rejects.toThrow(/another environment/);
  });

  it('refuses evidence that is not of a change record linked to this deployment (422)', async () => {
    // The change record is linked to the first deployment only.
    const r = await check(ids.second, { outcome: 'verified', evidenceIds: [ids.evidence] }).expect(
      422,
    );
    expect(r.body.code).toBe('verification_out_of_scope');
    // Evidence of another application's change record.
    const other = await report({ applicationId: p.analyticsApp });
    const oc = await verifiedChange(other.taskId!);
    const ev = await db.su.query<{ id: string }>(
      `SELECT id FROM evidence_records WHERE subject_type = 'change_record' AND subject_id = $1`,
      [oc.id],
    );
    const x = await check(ids.second, {
      outcome: 'verified',
      evidenceIds: [ev.rows[0]!.id],
    }).expect(422);
    expect(x.body.detail).toMatch(/another application/);
    // Unknown evidence id: a validation error.
    await check(ids.second, { outcome: 'verified', evidenceIds: [randomUUID()] }).expect(400);
  });

  it('refuses a check that is not post-release', async () => {
    const failed = await deploy(sha('a'), dg('a'), 'failed');
    expect((await check(failed, { outcome: 'verified' }).expect(409)).body.code).toBe('conflict');
    expect((await verification(failed)).summary.reason).toMatch(/never went live/);
    const before = new Date(Date.now() - 24 * 3_600_000).toISOString();
    await check(ids.second, { outcome: 'verified', observedAt: before }).expect(400);
    const future = new Date(Date.now() + 3_600_000).toISOString();
    await check(ids.second, { outcome: 'verified', observedAt: future }).expect(400);
    await check(ids.second, { outcome: 'maybe' }).expect(400);
    await check(ids.second, { outcome: 'verified', extra: 1 }).expect(400);
    await link(ids.second, {}).expect(400);
    await link(ids.second, { signalId: ids.signal, changeRecordId: ids.change }).expect(400);
  });

  it('lets the auditor read but not write (403)', async () => {
    expect((await verification(ids.first, carol)).summary.status).toBe('failed');
    expect((await check(ids.first, { outcome: 'verified' }, carol).expect(403)).body.code).toBe(
      'forbidden',
    );
    expect((await link(ids.second, { signalId: ids.signal }, carol).expect(403)).body.code).toBe(
      'forbidden',
    );
  });

  it("is 404 for another tenant's deployment", async () => {
    for (const r of [
      await bob.at(native.publicUrl).get(`/v1/deployments/${ids.first}/verification`, bh),
      await bob
        .at(native.publicUrl)
        .post(
          `/v1/deployments/${ids.first}/checks`,
          { checked: 'x', observedAt: soon(), outcome: 'verified' },
          bh,
        ),
      await bob
        .at(native.publicUrl)
        .post(`/v1/deployments/${ids.first}/verification-links`, { signalId: ids.signal }, bh),
    ])
      expect(r.status).toBe(404);
    // Bob naming Alice's tenant is not a member there.
    const denied = await bob
      .at(native.publicUrl)
      .get(`/v1/deployments/${ids.first}/verification`, h);
    expect([403, 404]).toContain(denied.status);
    await alice
      .at(native.publicUrl)
      .get(`/v1/deployments/${randomUUID()}/verification`, h)
      .expect(404);
  });
});
