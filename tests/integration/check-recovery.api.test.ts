import { startNative, stopNative } from '../support/native-api.js';
import { compareVerification } from '../support/deployment-verification.js';
import { createDecipheriv, createECDH, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  ApprovalRequest,
  Deployment,
  DeploymentList,
  DeploymentVerification,
  InvitationCreated,
  PushPayload,
  PushSubscription,
  ServiceOwnershipList,
  WorkQueuePage,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Recovery from a failed production check (ADR-0076): the deciding failed check of the live
 * production deployment is one `verification_due` episode (`verification:<id>:failed:<check>`)
 * routed like ADR-0072's follow-ups (on call, else admins and owners), until a remediation task
 * or a rollback under way answers it. A rollback is an ordinary requested deployment of an
 * earlier release (exact revision and artifact) whose promotion keeps its explicit approval, and
 * which is refused once a newer release went live. Real PostgreSQL with RLS and Keycloak tokens;
 * everything goes through the public API. Only the push service is a stand-in.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let relayDb: Kysely<DB>;
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let dave: ApiClient; // member, on call for the commerce application
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);
const dg = (c: string) => `sha256:${c.repeat(64)}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const soon = () => new Date(Date.now() + 1000).toISOString();

// ---------------------------------------------------------------- the push service stand-in
const push = {
  server: null as Server | null,
  base: '',
  seen: [] as { path: string; body: Buffer }[],
};
function browser() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') },
    /** RFC 8291 decryption, as the browser does it. */
    decrypt(body: Buffer): unknown {
      const salt = body.subarray(0, 16);
      const idlen = body[20]!;
      const asPublic = body.subarray(21, 21 + idlen);
      const ct = body.subarray(21 + idlen);
      const hmac = (k: Buffer, d: Buffer) => createHmac('sha256', k).update(d).digest();
      const expand = (prk: Buffer, info: string | Buffer, n: number) =>
        hmac(prk, Buffer.concat([Buffer.from(info), Buffer.from([1])])).subarray(0, n);
      const ikm = expand(
        hmac(auth, ecdh.computeSecret(asPublic)),
        Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), asPublic]),
        32,
      );
      const prk = hmac(salt, ikm);
      const d = createDecipheriv(
        'aes-128-gcm',
        expand(prk, 'Content-Encoding: aes128gcm\0', 16),
        expand(prk, 'Content-Encoding: nonce\0', 12),
      );
      d.setAuthTag(ct.subarray(ct.length - 16));
      const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
      return JSON.parse(plain.subarray(0, plain.length - 1).toString('utf8'));
    },
  };
}
const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sender = () => api.app.get(PushSender);
async function subscribe(who: ApiClient, b: ReturnType<typeof browser>, path: string) {
  const r = await who
    .post(
      '/v1/me/push-subscriptions',
      {
        endpoint: `https://push.example.test/${path}`,
        keys: b.keys,
        kinds: ['verification_due'],
      },
      h,
    )
    .expect(201);
  const sub = PushSubscription.parse(r.body);
  await db.su.query(`SET session_replication_role = replica`);
  await db.su.query(`UPDATE push_subscriptions SET endpoint = $2 WHERE id = $1`, [
    sub.id,
    `${push.base}/${path}`,
  ]);
  await db.su.query(`SET session_replication_role = DEFAULT`);
  return sub.id;
}
const deliveries = async (subscriptionId: string) =>
  (
    await db.su.query<{
      status: string;
      reason: string | null;
      kind: string;
      record_type: string;
      record_id: string;
      episode: string;
    }>(
      `SELECT status, reason, kind, record_type, record_id, episode FROM push_deliveries
        WHERE subscription_id = $1 ORDER BY created_at`,
      [subscriptionId],
    )
  ).rows;

// ---------------------------------------------------------------- the release flow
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
const requestDeployment = async (environment: string, revision: string, digest: string) =>
  Deployment.parse(
    (
      await alice
        .post(
          `/v1/applications/${p.commerceApp}/deployments`,
          { environment, revision, artifactDigest: digest },
          h,
        )
        .expect(201)
    ).body,
  );
const reportSucceeded = async (id: string) => {
  const cur = await deployment(id);
  await alice
    .post(`/v1/deployments/${id}/report`, { outcome: 'succeeded' }, ifm(cur.version))
    .expect(200);
};
/** Production: carol asks for deployment.promote, alice approves, carol promotes, alice reports. */
const deployProduction = async (revision: string, digest: string) => {
  const d = await requestDeployment('production', revision, digest);
  const req = ApprovalRequest.parse(
    (
      await carol
        .post(
          `/v1/companies/${p.company}/approval-requests`,
          { action: 'deployment.promote', target: { deploymentId: d.id }, reason: 'Fix release' },
          h,
        )
        .expect(201)
    ).body,
  );
  await alice
    .post(
      `/v1/approval-requests/${req.id}/decisions`,
      { decision: 'approve', reason: 'checked' },
      ifm(req.version),
    )
    .expect(200);
  const cur = await deployment(d.id);
  await carol.post(`/v1/deployments/${d.id}/promote`, {}, ifm(cur.version)).expect(200);
  await reportSucceeded(d.id);
  return d.id;
};
const check = async (id: string, body: Record<string, unknown> = {}) =>
  DeploymentVerification.parse(
    (
      await dave
        .post(
          `/v1/deployments/${id}/checks`,
          {
            checked: 'Checkout 5xx rate under 0.1% for 30 minutes',
            observedAt: soon(),
            outcome: 'verified',
            evidenceUrls: ['https://grafana.example.test/d/checkout'],
            ...body,
          },
          h,
        )
        .expect(201)
    ).body,
  );
const setOnCall = async (userId: string | null) => {
  const list = ServiceOwnershipList.parse(
    (await alice.get(`/v1/companies/${p.company}/service-ownership`, h).expect(200)).body,
  );
  const app = list.items.find((o) => o.applicationId === p.commerceApp)!;
  await alice
    .put(`/v1/applications/${p.commerceApp}/on-call`, { onCallUserId: userId }, ifm(app.version))
    .expect(200);
};
const due = async (who: ApiClient, t = p.tenant) =>
  WorkQueuePage.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${t}/work-queue?kind=verification_due&limit=100`)
        .expect(200)
    ).body,
  ).items;
const dueFor = async (who: ApiClient, deploymentId: string) =>
  (await due(who)).filter((i) => i.record.id === deploymentId);

beforeAll(async () => {
  push.server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      push.seen.push({ path: req.url!, body: Buffer.concat(chunks) });
      res.writeHead(201);
      res.end();
    });
  });
  await new Promise<void>((r) => push.server!.listen(0, '127.0.0.1', r));
  push.base = `http://127.0.0.1:${(push.server.address() as AddressInfo).port}`;
  const vapid = createECDH('prime256v1');
  vapid.generateKeys();
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startApi(db, {
    env: {
      VAPID_PUBLIC_KEY: vapid.getPublicKey().toString('base64url'),
      VAPID_PRIVATE_KEY: vapid.getPrivateKey().toString('base64url'),
      VAPID_SUBJECT: 'mailto:ops@example.test',
      ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true',
    },
  });
  relayDb = createDb(db.runtimeUrl, { max: 2 });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'recovery-tenant');
  for (const [who, role] of [
    [carol, 'admin'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'recovery-other');
  await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };
  for (const [n, c] of [
    ['alice', alice],
    ['carol', carol],
    ['dave', dave],
  ] as const)
    ids[n] = (await c.get('/v1/me').expect(200)).body.id;
  ids.repo = (
    await db.su.query<{ id: string }>(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
       VALUES ($1,$2,$3,'local_git','acme','orders','local_git','file:///srv/git/acme/orders',$4) RETURNING id`,
      [p.tenant, p.company, p.commerceApp, ids.alice],
    )
  ).rows[0]!.id;
  for (const c of ['a', 'b', 'c', 'd', 'e']) await recordBuild(sha(c), dg(c));
  ids.task = (
    await alice
      .post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'Fix checkout pool exhaustion' }, h)
      .expect(201)
  ).body.id;
  await setOnCall(ids.dave!);
  await drain(); // setup events plan nothing (no subscriptions yet)
});

afterAll(async () => {
  await stopNative(native?.child);
  await relayDb?.destroy();
  await api?.close();
  await db?.drop();
  push.server?.close();
});

beforeEach(() => {
  push.seen.length = 0;
});

const verification = (id: string, who: ApiClient = alice) =>
  compareVerification(who, native.publicUrl, id, h);
const failed = (id: string, body: Record<string, unknown> = {}) =>
  check(id, { outcome: 'failed', checked: 'Checkout 5xx rate above 2% for 10 minutes', ...body });
const recover = (
  who: ApiClient,
  id: string,
  checkId: string,
  what: string,
  body: unknown,
  hh = h,
) => who.at(native.publicUrl).post(`/v1/deployments/${id}/checks/${checkId}/${what}`, body, hh);
const askPromotion = async (deploymentId: string) =>
  ApprovalRequest.parse(
    (
      await carol
        .post(
          `/v1/companies/${p.company}/approval-requests`,
          { action: 'deployment.promote', target: { deploymentId }, reason: 'Roll back' },
          h,
        )
        .expect(201)
    ).body,
  );

describe('recovery from a failed production check (ADR-0076)', () => {
  const daveBrowser = browser();
  const aliceBrowser = browser();

  it('makes the deciding failed check one episode for the on-call person, pushed once', async () => {
    ids.daveSub = await subscribe(dave, daveBrowser, 'dave');
    ids.aliceSub = await subscribe(alice, aliceBrowser, 'alice');
    ids.d0 = await deployProduction(sha('a'), dg('a'));
    ids.d1 = await deployProduction(sha('b'), dg('b'));
    await drain();
    for (const who of [alice, carol, dave]) expect(await due(who)).toEqual([]);

    const v = await failed(ids.d1);
    ids.c1 = v.checks[0]!.id;
    expect(v.summary.status).toBe('failed');
    expect(v.recovery).toMatchObject({
      checkId: ids.c1,
      state: 'needed',
      rollbackUnavailable: null,
    });
    // Earlier release, exact revision and artifact; never the live revision itself.
    expect(v.recovery!.rollbackTargets).toEqual([
      expect.objectContaining({
        deploymentId: ids.d0,
        revision: sha('a'),
        artifactDigest: dg('a'),
      }),
    ]);
    expect(v.recovery!.taskCandidates.map((t) => t.id)).toContain(ids.task);

    const [item, ...rest] = await dueFor(dave, ids.d1);
    expect(rest).toEqual([]);
    expect(item).toMatchObject({
      kind: 'verification_due',
      record: { type: 'deployment', id: ids.d1 },
      actor: { type: 'you' },
      link: { resource: 'deployment', id: ids.d1, tab: null, anchor: 'recovery' },
    });
    expect(item!.detail).toMatch(/post-release check failed/);
    expect(item!.detail).toMatch(/You are on call/);
    expect(await dueFor(alice, ids.d1)).toEqual([]);
    expect(await dueFor(carol, ids.d1)).toEqual([]);

    await drain();
    expect(await sender().runOnce()).toMatchObject({ sent: 1, skipped: 1 });
    expect(await deliveries(ids.daveSub)).toEqual([
      {
        status: 'sent',
        reason: null,
        kind: 'verification_due',
        record_type: 'deployment',
        record_id: ids.d1,
        episode: `verification:${ids.d1}:failed:${ids.c1}`,
      },
    ]);
    expect(PushPayload.parse(daveBrowser.decrypt(push.seen[0]!.body))).toEqual({
      title: 'AI Company OS',
      body: 'A production release failed its post-release check in Acme.',
      // The queue link with its anchor (ADR-0096): the click lands on the recovery section.
      url: `/t/${p.tenant}/d/${ids.d1}#recovery-h`,
      tag: `verification_due:${ids.d1}`,
    });
    // Duplicate delivery: a replayed event (or a second relay pass) plans nothing new.
    await db.su.query(
      `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
       VALUES ($1, 'DeploymentVerificationRecorded', 'deployment', $2, 1, '{}')`,
      [p.tenant, ids.d1],
    );
    await drain();
    expect(await sender().runOnce()).toMatchObject({ claimed: 0 });
    expect(await deliveries(ids.daveSub)).toHaveLength(1);
  });

  it('ends with a correction that verifies; a correction that fails again is a new episode', async () => {
    const v = await check(ids.d1!, { correctsId: ids.c1 });
    ids.c2 = v.checks.find((c) => c.correctsId === ids.c1)!.id;
    expect(v.summary.status).toBe('verified');
    expect(v.recovery).toBeNull();
    expect(await dueFor(dave, ids.d1!)).toEqual([]);
    await drain();
    expect(await sender().runOnce()).toMatchObject({ claimed: 0 });

    // A later failed check, planned; then corrected by another failed check before sending:
    // the first delivery is stale, the correction's own episode is sent.
    ids.c3 = (await failed(ids.d1!)).checks[0]!.id;
    await drain();
    const v4 = await failed(ids.d1!, { correctsId: ids.c3 });
    ids.c4 = v4.checks.find((c) => c.correctsId === ids.c3)!.id;
    expect(v4.recovery?.checkId).toBe(ids.c4);
    await drain();
    expect(await sender().runOnce()).toMatchObject({ sent: 1 });
    const dd = (await deliveries(ids.daveSub)).slice(1);
    expect(dd.map((d) => [d.episode, d.status, d.reason])).toEqual([
      [
        `verification:${ids.d1}:failed:${ids.c3}`,
        'skipped',
        'a later verification episode replaced it',
      ],
      [`verification:${ids.d1}:failed:${ids.c4}`, 'sent', null],
    ]);
  });

  it('refuses another tenant, an auditor, a check that no longer decides and a foreign target', async () => {
    const body = { taskId: ids.task };
    // Another tenant: its member is not one here, and with its own tenant the deployment is 404.
    await recover(bob, ids.d1!, ids.c4!, 'remediation-tasks', body).expect(404);
    await recover(bob, ids.d1!, ids.c4!, 'remediation-tasks', body, bh).expect(404);
    await recover(bob, ids.d1!, ids.c4!, 'rollbacks', { targetDeploymentId: ids.d0 }, bh).expect(
      404,
    );
    // Wrong role: an auditor records nothing.
    await db.su.query(
      `UPDATE memberships SET role = 'auditor' WHERE user_id = $1 AND tenant_id = $2`,
      [ids.dave, p.tenant],
    );
    try {
      await recover(dave, ids.d1!, ids.c4!, 'remediation-tasks', body).expect(403);
      await recover(dave, ids.d1!, ids.c4!, 'rollbacks', { targetDeploymentId: ids.d0 }).expect(
        403,
      );
    } finally {
      await db.su.query(
        `UPDATE memberships SET role = 'member' WHERE user_id = $1 AND tenant_id = $2`,
        [ids.dave, p.tenant],
      );
    }
    // Only the deciding failed check is answered: a corrected or verified one is 409.
    for (const c of [ids.c1!, ids.c2!, ids.c3!])
      await recover(dave, ids.d1!, c, 'remediation-tasks', body).expect(409);
    // A check of another deployment is not found under this one.
    await recover(dave, ids.d0!, ids.c4!, 'remediation-tasks', body).expect(404);
    // Unknown task, the live revision itself, and a strict body.
    const unknownTask = await recover(dave, ids.d1!, ids.c4!, 'remediation-tasks', {
      taskId: randomUUID(),
    }).expect(400);
    expect(unknownTask.body.code).toBe('validation_failed');
    const self = await recover(dave, ids.d1!, ids.c4!, 'rollbacks', {
      targetDeploymentId: ids.d1,
    }).expect(400);
    expect(self.body.errors[0].path).toBe('targetDeploymentId');
    await recover(dave, ids.d1!, ids.c4!, 'rollbacks', {
      targetDeploymentId: ids.d0,
      revision: sha('a'),
    }).expect(400);
    expect((await verification(ids.d1!)).checks.flatMap((c) => c.responses)).toEqual([]);
  });

  it('keeps a requested rollback in the queue until its promotion approval is asked for', async () => {
    const r = await recover(dave, ids.d1!, ids.c4!, 'rollbacks', {
      targetDeploymentId: ids.d0,
      note: 'Back to the last good release',
    }).expect(201);
    const v = DeploymentVerification.parse(r.body);
    const [resp] = v.checks.find((c) => c.id === ids.c4)!.responses;
    expect(resp).toMatchObject({
      kind: 'rollback',
      active: true,
      note: 'Back to the last good release',
      rollback: {
        revision: sha('a'),
        artifactDigest: dg('a'),
        status: 'requested',
        approvalRequestId: null,
      },
    });
    ids.rollback = resp!.rollback!.deploymentId;
    expect(await deployment(ids.rollback)).toMatchObject({
      status: 'requested',
      rollsBackDeploymentId: ids.d1,
      requiresApproval: true,
      approvalRequestId: null,
    });
    expect(v.recovery).toMatchObject({ state: 'rollback_unapproved', rollbackTargets: [] });
    expect(v.recovery!.rollbackUnavailable).toMatch(/already requested/);
    // Nothing was promoted, and promoting without an approval is still refused.
    await carol
      .post(
        `/v1/deployments/${ids.rollback}/promote`,
        {},
        ifm((await deployment(ids.rollback)).version),
      )
      .expect(409);
    const [item] = await dueFor(dave, ids.d1!);
    expect(item!.detail).toMatch(/rollback is requested/);
    expect(item!.link.anchor).toBe('recovery');
    // A second rollback from the same check is refused.
    await recover(carol, ids.d1!, ids.c4!, 'rollbacks', { targetDeploymentId: ids.d0 }).expect(409);
    // Asking for the approval puts the rollback in hand: the follow-up ends; nobody approved it.
    ids.approval = (await askPromotion(ids.rollback)).id;
    expect(await dueFor(dave, ids.d1!)).toEqual([]);
    const after = await verification(ids.d1!);
    expect(after.recovery?.state).toBe('in_hand');
    expect(after.checks[0]!.responses[0]!.rollback?.approvalRequestId).toBe(ids.approval);
  });

  it('links a remediation task once', async () => {
    const v = DeploymentVerification.parse(
      (await recover(dave, ids.d1!, ids.c4!, 'remediation-tasks', { taskId: ids.task }).expect(201))
        .body,
    );
    expect(v.checks[0]!.responses.map((x) => [x.kind, x.task?.id ?? null, x.active])).toEqual([
      ['rollback', null, true],
      ['remediation_task', ids.task, true],
    ]);
    expect(v.recovery!.taskCandidates.map((t) => t.id)).not.toContain(ids.task);
    await recover(dave, ids.d1!, ids.c4!, 'remediation-tasks', { taskId: ids.task }).expect(409);
  });

  it('refuses to execute the rollback once a newer release went live, closing its approval', async () => {
    const req = ApprovalRequest.parse(
      (await alice.get(`/v1/approval-requests/${ids.approval}`, h).expect(200)).body,
    );
    const approved = ApprovalRequest.parse(
      (
        await alice
          .post(
            `/v1/approval-requests/${ids.approval}/decisions`,
            { decision: 'approve', reason: 'Roll back' },
            ifm(req.version),
          )
          .expect(200)
      ).body,
    );
    expect(approved.status).toBe('approved');
    // Meanwhile a fix-forward release goes live.
    ids.d2 = await deployProduction(sha('e'), dg('e'));
    const rb = await deployment(ids.rollback!);
    const refused = await carol
      .post(`/v1/deployments/${ids.rollback}/promote`, {}, ifm(rb.version))
      .expect(409);
    expect(refused.body.detail).toMatch(/newer release .* went live/);
    expect(await deployment(ids.rollback!)).toMatchObject({ status: 'requested' });
    expect(await deployment(ids.d2)).toMatchObject({ status: 'succeeded' });
    expect(
      ApprovalRequest.parse(
        (await alice.get(`/v1/approval-requests/${ids.approval}`, h).expect(200)).body,
      ).status,
    ).toBe('failed');
    // The superseded deployment is no longer anyone's follow-up, and offers no rollback.
    for (const who of [alice, carol, dave]) expect(await due(who)).toEqual([]);
    const v = await verification(ids.d1!);
    expect(v.recovery!.rollbackUnavailable).toMatch(/A later deployment is live/);
    const list = DeploymentList.parse(
      (
        await alice
          .get(`/v1/applications/${p.commerceApp}/deployments?environment=production`, h)
          .expect(200)
      ).body,
    );
    expect(list.items.find((d) => d.id === ids.d1)?.status).toBe('succeeded');
  });

  it('is enforced by the database as well (migration 0062)', async () => {
    // The moot rollback cannot be approved even past the API (the 0019 guard set aside, in one
    // implicit transaction that rolls back).
    await expect(
      db.su.query(
        `ALTER TABLE deployments DISABLE TRIGGER deployments_guard;
         UPDATE deployments SET status = 'approved' WHERE id = '${ids.rollback}'`,
      ),
    ).rejects.toThrow(/promoted only while the deployment it rolls back is live/);
    expect(await deployment(ids.rollback!)).toMatchObject({ status: 'requested' });
    // A response answers a failed check only, and is never changed.
    await expect(
      db.su.query(
        `INSERT INTO deployment_check_responses
           (tenant_id, company_id, deployment_id, verification_id, kind, task_id, responded_by)
         VALUES ($1, $2, $3, $4, 'remediation_task', $5, $6)`,
        [p.tenant, p.company, ids.d1, ids.c2, ids.task, ids.dave],
      ),
    ).rejects.toThrow(/answers a failed check/);
    await expect(
      db.su.query(
        `UPDATE deployment_check_responses SET note = 'edited' WHERE deployment_id = $1`,
        [ids.d1],
      ),
    ).rejects.toThrow();
  });
});
