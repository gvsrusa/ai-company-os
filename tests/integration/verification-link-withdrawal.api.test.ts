import { compareVerification } from '../support/deployment-verification.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ChangeRecord,
  Deployment,
  DeploymentVerification,
  InvitationCreated,
  ReleaseOverviewPage,
  SignalIntake,
} from '@aicos/contracts';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import {
  compareApiRead,
  startNative,
  stopNative,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Withdrawal of a deployment verification link (ADR-0068): append-only, once per link; withdrawn
 * links stop saying what the deployment fixes and their evidence is no longer citable; checks
 * that already cited it stay as history, are flagged, and stop deciding the status until
 * corrected. A withdrawal racing a citation resolves one way consistently. Real PostgreSQL with
 * RLS and Keycloak tokens; everything goes through the public API.
 */
let db: TestDatabase;
let api: RustTestApi;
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
const cell = async () => {
  const page = ReleaseOverviewPage.parse(
    await compareApiRead(rustAlice, alice, `/v1/companies/${p.company}/release-overview`, h),
  );
  const live = page.items.find((i) => i.applicationId === p.commerceApp)!.staging.lastSuccess;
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
const deploy = async (revision: string, digest: string) => {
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
  await alice
    .post(`/v1/deployments/${d.id}/report`, { outcome: 'succeeded' }, ifm(cur.version))
    .expect(200);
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
const withdraw = (
  id: string,
  linkId: string,
  body: Record<string, unknown> = { reason: 'The fix shipped in the next release.' },
  as: ApiClient = dave,
  headers: Record<string, string> = h,
) =>
  as
    .at(native.publicUrl)
    .post(`/v1/deployments/${id}/verification-links/${linkId}/withdraw`, body, headers);

/** A staging signal with a verified change record, both linked to `deploymentId`. */
const linkedChange = async (deploymentId: string) => {
  const s = await report({ applicationId: p.commerceApp, environment: 'staging' });
  await link(deploymentId, { signalId: s.id }).expect(201);
  const c = await verifiedChange(s.taskId!);
  const v = DeploymentVerification.parse(
    (await link(deploymentId, { changeRecordId: c.id }).expect(201)).body,
  );
  const l = v.links.find((x) => x.target.type === 'change_record' && x.target.id === c.id)!;
  if (l.target.type !== 'change_record') throw new Error('unreachable');
  return {
    signalId: s.id,
    signalLinkId: v.links.find((x) => x.target.id === s.id)!.id,
    changeId: c.id,
    linkId: l.id,
    evidenceId: l.target.evidenceIds[0]!,
  };
};

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'withdraw-tenant');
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
  const bobTenant = await createTenant(bob, 'withdraw-other');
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

describe('signal environment', () => {
  it('records staging and production as reported, and none as not reported', async () => {
    // The same bodies the web form's server action sends (environment omitted when "Not reported").
    const staging = await report({ applicationId: p.commerceApp, environment: 'staging' });
    const production = await report({ applicationId: p.commerceApp, environment: 'production' });
    const none = await report({ applicationId: p.commerceApp });
    expect(staging.environment).toBe('staging');
    expect(production.environment).toBe('production');
    expect(none.environment).toBeNull();
    await dave
      .post(
        `/v1/companies/${p.company}/signals`,
        { kind: 'incident', severity: 'high', title: 'x', environment: 'any' },
        h,
      )
      .expect(400);
    ids.first = await deploy(sha('a'), dg('a'));
    // A production signal does not attach to a staging deployment; staging and unreported do.
    expect((await link(ids.first, { signalId: production.id }).expect(422)).body.code).toBe(
      'verification_out_of_scope',
    );
    await link(ids.first, { signalId: staging.id }).expect(201);
    await link(ids.first, { signalId: none.id }).expect(201);
  });
});

describe('withdrawing a verification link', () => {
  it('flags a check that cited it, keeps it as history and makes the status unknown', async () => {
    const x = await linkedChange(ids.first);
    Object.assign(ids, { link: x.linkId, evidence: x.evidenceId, signalLink: x.signalLinkId });
    let v = DeploymentVerification.parse(
      (
        await check(ids.first, {
          outcome: 'verified',
          evidenceIds: [x.evidenceId],
        }).expect(201)
      ).body,
    );
    ids.check = v.checks[0]!.id;
    expect(v.summary.status).toBe('verified');
    expect(v.checks[0]!.reliesOnWithdrawnLinkIds).toEqual([]);
    expect((await cell()).verification.status).toBe('verified');

    v = DeploymentVerification.parse(
      (
        await withdraw(ids.first, x.linkId, {
          reason: 'This change shipped in the next release.',
        }).expect(201)
      ).body,
    );
    const l = v.links.find((k) => k.id === x.linkId)!;
    expect(l.withdrawal).toMatchObject({
      reason: 'This change shipped in the next release.',
      withdrawnAt: expect.any(String),
    });
    // The check stays exactly as recorded, flagged.
    const c = v.checks.find((k) => k.id === ids.check)!;
    expect(c).toMatchObject({
      outcome: 'verified',
      evidenceIds: [x.evidenceId],
      correctedById: null,
      reliesOnWithdrawnLinkIds: [x.linkId],
    });
    expect(v.summary).toMatchObject({ status: 'unknown', checkId: null });
    expect(v.summary.reason).toMatch(/withdrawn link/);
    expect((await cell()).verification.status).toBe('unknown');
    // Other links are untouched.
    expect(v.links.find((k) => k.id === x.signalLinkId)!.withdrawal).toBeNull();
    // Historical rendering survives a re-read (and the auditor sees the same).
    const again = await verification(ids.first, carol);
    expect(again.checks.find((k) => k.id === ids.check)!.reliesOnWithdrawnLinkIds).toEqual([
      x.linkId,
    ]);
  });

  it('is withdrawn once (409) and the row never changes', async () => {
    expect((await withdraw(ids.first, ids.link).expect(409)).body.code).toBe('conflict');
    await expect(
      db.su.query(
        `UPDATE deployment_verification_link_withdrawals SET reason = 'x' WHERE link_id = $1`,
        [ids.link],
      ),
    ).rejects.toThrow();
    await expect(
      db.su.query(`DELETE FROM deployment_verification_link_withdrawals WHERE link_id = $1`, [
        ids.link,
      ]),
    ).rejects.toThrow();
  });

  it('refuses new citations of a withdrawn link and re-linking the record', async () => {
    const r = await check(ids.first, { outcome: 'verified', evidenceIds: [ids.evidence] }).expect(
      422,
    );
    expect(r.body.code).toBe('verification_out_of_scope');
    expect(r.body.detail).toMatch(/withdrawn/);
    // The database refuses it too.
    const v = await db.su.query<{ id: string }>(
      `INSERT INTO deployment_verifications (tenant_id, company_id, deployment_id, checked, observed_at, outcome, recorded_by)
       VALUES ($1,$2,$3,'probe',now(),'verified',$4) RETURNING id`,
      [p.tenant, p.company, ids.first, ids.alice],
    );
    await expect(
      db.su.query(
        `INSERT INTO deployment_verification_evidence (tenant_id, company_id, verification_id, evidence_id)
         VALUES ($1,$2,$3,$4)`,
        [p.tenant, p.company, v.rows[0]!.id, ids.evidence],
      ),
    ).rejects.toThrow(/withdrawn/);
    const changeId = (
      await db.su.query<{ change_record_id: string }>(
        `SELECT change_record_id FROM deployment_verification_links WHERE id = $1`,
        [ids.link],
      )
    ).rows[0]!.change_record_id;
    await link(ids.first, { changeRecordId: changeId }).expect(409);
  });

  it('a correction of the flagged check decides the status again', async () => {
    const v = DeploymentVerification.parse(
      (
        await check(ids.first, {
          outcome: 'verified',
          checked: 'Re-checked with the dashboard only',
          evidenceUrls: ['https://grafana.example/d/checkout'],
          correctsId: ids.check,
        }).expect(201)
      ).body,
    );
    expect(v.summary.status).toBe('verified');
    expect(v.checks.find((k) => k.id === ids.check)!.correctedById).toEqual(expect.any(String));
  });

  it('withdrawal racing a new citation resolves one way, consistently', async () => {
    ids.second = await deploy(sha('b'), dg('b'));
    const outcomes: string[] = [];
    for (let i = 0; i < 3; i++) {
      const x = await linkedChange(ids.second);
      const [c, w] = await Promise.all([
        check(ids.second, { outcome: 'verified', evidenceIds: [x.evidenceId] }),
        withdraw(ids.second, x.linkId),
      ]);
      // The withdrawal always lands; the citation either landed first or is refused.
      expect(w.status).toBe(201);
      expect([201, 422]).toContain(c.status);
      const v = await verification(ids.second);
      const citing = v.checks.filter((k) => k.evidenceIds.includes(x.evidenceId));
      if (c.status === 201) {
        expect(citing).toHaveLength(1);
        expect(citing[0]!.reliesOnWithdrawnLinkIds).toEqual([x.linkId]);
        outcomes.push('citation first');
      } else {
        expect(c.body.code).toBe('verification_out_of_scope');
        expect(citing).toEqual([]);
        outcomes.push('withdrawal first');
      }
      // Never an unflagged check citing a withdrawn link.
      const withdrawnChanges = new Set(v.links.filter((k) => k.withdrawal).map((k) => k.target.id));
      const ev = await db.su.query<{ verification_id: string; subject_id: string }>(
        `SELECT ev.verification_id, r.subject_id FROM deployment_verification_evidence ev
           JOIN evidence_records r ON r.id = ev.evidence_id
           JOIN deployment_verifications v ON v.id = ev.verification_id
          WHERE v.deployment_id = $1`,
        [ids.second],
      );
      for (const row of ev.rows.filter((r) => withdrawnChanges.has(r.subject_id)))
        expect(
          v.checks.find((k) => k.id === row.verification_id)!.reliesOnWithdrawnLinkIds.length,
        ).toBeGreaterThan(0);
    }
    expect(outcomes).toHaveLength(3);
  });

  it('withdrawing a signal link moves it to history without flagging checks', async () => {
    const v = DeploymentVerification.parse(
      (await withdraw(ids.first, ids.signalLink).expect(201)).body,
    );
    expect(v.links.find((k) => k.id === ids.signalLink)!.withdrawal).not.toBeNull();
    expect(v.summary.status).toBe('verified');
    expect(v.nearbySignals.items.map((s) => s.id)).not.toContain(
      v.links.find((k) => k.id === ids.signalLink)!.target.id,
    );
  });

  it('validates the request and scopes the link to the deployment', async () => {
    const fresh = await linkedChange(ids.second);
    await withdraw(ids.second, fresh.linkId, {}).expect(400);
    await withdraw(ids.second, fresh.linkId, { reason: '   ' }).expect(400);
    await withdraw(ids.second, fresh.linkId, { reason: 'x', extra: 1 }).expect(400);
    // A link of another deployment, or no link at all, is not found here.
    await withdraw(ids.first, fresh.linkId).expect(404);
    await withdraw(ids.second, randomUUID()).expect(404);
    await withdraw(ids.second, 'not-a-uuid').expect(400);
    ids.fresh = fresh.linkId;
  });

  it('lets the auditor read but not withdraw (403)', async () => {
    expect((await withdraw(ids.second, ids.fresh, undefined, carol).expect(403)).body.code).toBe(
      'forbidden',
    );
    expect((await verification(ids.second)).links.find((k) => k.id === ids.fresh)!.withdrawal).toBe(
      null,
    );
  });

  it("is 404 for another tenant's deployment", async () => {
    await withdraw(ids.second, ids.fresh, undefined, bob, bh).expect(404);
    const denied = await withdraw(ids.second, ids.fresh, undefined, bob, h);
    expect([403, 404]).toContain(denied.status);
    expect((await verification(ids.second)).links.find((k) => k.id === ids.fresh)!.withdrawal).toBe(
      null,
    );
    // RLS: as the runtime role, another tenant's member sees none of these withdrawals and
    // cannot insert one; this tenant's member sees them.
    const bobId = (await bob.get('/v1/me').expect(200)).body.id as string;
    const seen = (userId: string, tenantId: string) =>
      asRuntime(db.runtimeUrl, { userId, tenantId }, async (c) =>
        Number(
          (
            await c.query<{ n: string }>(
              'SELECT count(*)::text AS n FROM deployment_verification_link_withdrawals',
            )
          ).rows[0]!.n,
        ),
      );
    expect(await seen(bobId, bh['X-Tenant-Id']!)).toBe(0);
    expect(await seen(bobId, p.tenant)).toBe(0);
    expect(await seen(ids.alice, p.tenant)).toBeGreaterThan(0);
    await expect(
      asRuntime(db.runtimeUrl, { userId: bobId, tenantId: p.tenant }, (c) =>
        c.query(
          `INSERT INTO deployment_verification_link_withdrawals (tenant_id, company_id, deployment_id, link_id, reason, withdrawn_by)
           VALUES ($1,$2,$3,$4,'x',$5)`,
          [p.tenant, p.company, ids.second, ids.fresh, bobId],
        ),
      ),
    ).rejects.toThrow();
  });
});
