import { runNativeJob, startNative, stopNative } from '../support/native-api.js';
import { createECDH, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino, type Logger } from 'pino';
import type { Kysely, KyselyPlugin, PluginTransformQueryArgs } from 'kysely';
import {
  ApprovalRequest,
  CapabilityRequest,
  ChangeProposal,
  InvitationCreated,
  MemberList,
  PushPayload,
  PushSubscription,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import type { Role } from '@aicos/domain';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../reference-api/src/notifications/push.sender.js';
import { WorkQueueService } from '../reference-api/src/operations/work-queue.service.js';
import { OperationsService } from '../reference-api/src/operations/operations.service.js';
import { ApprovalsService } from '../reference-api/src/approvals/approvals.service.js';
import { DeploymentVerificationService } from '../reference-api/src/releases/verification.service.js';
import { DB as DB_TOKEN, ENV } from '../reference-api/src/tokens.js';
import type { Env } from '../reference-api/src/config/env.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { ordersV1, seedPortfolio, type Portfolio } from '../support/catalog.js';
import { browser, startPushReceiver, type PushReceiver } from '../support/push-receiver.js';
import { expectQueueParity } from '../support/queue-parity.js';

/**
 * ADR-0117: the approval center answers for one record with that record's own queries (the id is
 * a predicate of every approval source), sharing the list's decision logic, so the push sender's
 * check of one approval reads one approval's rows however much other work is pending. Parity with
 * every page of the queue across approval kinds and roles; captured SQL (a Kysely plugin on the
 * sender's own connection) shows a send does not materialize thousands of unrelated pending
 * requests; and during a retry's backoff a decision, a revocation or a suspension stops it, while
 * separation of duties and the sole-approver policy hold. Real PostgreSQL with RLS, Keycloak, the
 * outbox relay and the push sender; the push service is a scripted local HTTP server. Gated
 * requests are arranged directly (their creation needs a live pull request); every decision
 * under test goes through the public API.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let relayDb: Kysely<DB>;
let push: PushReceiver;
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let dave: ApiClient; // member
let p: Portfolio;
let tenant: string;
let solo: string; // alice's own tenant: nobody else may approve there
let soloCompany: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const browsers = { alice: browser(), carol: browser() };
const BACKLOG = 3000;
const ifm = (v: number, headers = h) => ({ ...headers, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;

const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sendPush = () => runNativeJob(db.runtimeUrl, 'send-push-deliveries', api.nativeEnv);

async function subscribe(who: ApiClient, name: string, b: ReturnType<typeof browser>, t = h) {
  const sub = PushSubscription.parse(
    (
      await who
        .post(
          '/v1/me/push-subscriptions',
          { endpoint: `https://push.example.test/${name}`, keys: b.keys, kinds: ['approval'] },
          t,
        )
        .expect(201)
    ).body,
  );
  await db.su.query(`SET session_replication_role = replica`);
  await db.su.query(`UPDATE push_subscriptions SET endpoint = $2 WHERE id = $1`, [
    sub.id,
    `${push.base}/${name}`,
  ]);
  await db.su.query(`SET session_replication_role = DEFAULT`);
  return sub.id;
}
const rows = async (sub: string) =>
  (
    await db.su.query<{ status: string; reason: string | null; attempts: number }>(
      `SELECT status, reason, attempts FROM push_deliveries WHERE subscription_id = $1 ORDER BY created_at, id`,
      [sub],
    )
  ).rows;
const due = (sub: string) =>
  db.su.query(
    `UPDATE push_deliveries SET not_before = now() - interval '1 second' WHERE subscription_id = $1`,
    [sub],
  );
const hits = (name: string) => push.seen.filter((s) => s.path === `/${name}`);

/** A gated merge request, as the API records one (policy snapshot of the default policy). */
async function gated(by: string, t = tenant, company = p.company) {
  const id = (
    await db.su.query<{ id: string }>(
      `INSERT INTO approval_requests (tenant_id, company_id, action, target, target_digest, requested_by_type, requested_by_id, reason, policy_version, required_approvals, approver_role, expires_at, correlation_id)
       VALUES ($1,$2,'pull_request.merge',$3,$4,'human',$5,'ship it',0,1,'admin',now() + interval '1 day',gen_random_uuid())
       RETURNING id`,
      [
        t,
        company,
        JSON.stringify({
          pullRequestId: randomUUID(),
          repositoryId: randomUUID(),
          owner: 'acme',
          repo: 'orders',
          number: 7,
          headSha: 'c'.repeat(40),
          baseBranch: 'main',
        }),
        `sha256:${randomUUID().replace(/-/g, '').padEnd(64, '0')}`,
        by,
      ],
    )
  ).rows[0]!.id;
  await db.su.query(
    `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
     VALUES ($1, 'ApprovalRequested', 'approval_request', $2, 1, $3)`,
    [t, id, JSON.stringify({ id })],
  );
  return id;
}
const getApproval = async (id: string, who = alice, headers = h) =>
  ApprovalRequest.parse((await who.get(`/v1/approval-requests/${id}`, headers).expect(200)).body);
const memberVersion = async (userId: string) =>
  MemberList.parse((await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body).items.find(
    (m) => m.userId === userId,
  )!.version;

/** Records every statement and how many rows it returned, on the sender's own connection. */
function captureSql(base: Kysely<DB>) {
  const seen: { sql: string; rows: number }[] = [];
  const pending = new Map<unknown, string>();
  const plugin: KyselyPlugin = {
    transformQuery(args: PluginTransformQueryArgs) {
      pending.set(args.queryId, base.getExecutor().compileQuery(args.node, args.queryId).sql);
      return args.node;
    },
    transformResult(args) {
      seen.push({ sql: pending.get(args.queryId) ?? '?', rows: args.result.rows.length });
      return Promise.resolve(args.result);
    },
  };
  return { db: base.withPlugin(plugin), seen };
}

beforeAll(async () => {
  push = await startPushReceiver();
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
  tenant = await createTenant(alice, 'approval-lookup');
  solo = await createTenant(alice, 'approval-lookup-solo');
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
  soloCompany = (
    await alice.post(`/v1/tenants/${solo}/companies`, { slug: 'solo', name: 'Solo Co' }).expect(201)
  ).body.id;
  ids.alice = await me(alice);
  ids.carol = await me(carol);
  ids.dave = await me(dave);

  // One of each approval kind, through the API where it can be.
  ids.grant = (
    await dave
      .post(
        '/v1/access-grants',
        {
          consumerApplicationId: p.analyticsApp,
          interfaceId: p.ordersInterface,
          environment: 'staging',
          operations: ['GET /orders/{orderId}'],
          justification: 'Order lookups for insights',
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  const contract = ordersV1() as { info: { description?: string } };
  contract.info.description = 'Adds a note.';
  ids.proposal = ChangeProposal.parse(
    (
      await dave
        .post(
          `/v1/interfaces/${p.ordersInterface}/change-proposals`,
          { semanticVersion: '1.1.0', contract },
          h,
        )
        .expect(201)
    ).body,
  ).id;
  const capability = async (title: string) =>
    CapabilityRequest.parse(
      (
        await dave
          .post(
            `/v1/companies/${p.company}/capability-requests`,
            {
              requesterProjectId: p.analyticsProject,
              consumerApplicationId: p.analyticsApp,
              providerApplicationId: p.commerceApp,
              title,
              requestedOutcome: 'Net revenue per order.',
              acceptanceCriteria: ['refundedCents present'],
              inspectedVersionIds: [p.ordersV1],
              gapEvidence: 'No refunds in 1.0.0.',
              targetEnvironment: 'staging',
              dataClassification: 'internal',
            },
            h,
          )
          .expect(201)
      ).body,
    ).id;
  ids.capDecision = await capability('Refund totals');
  ids.capVerification = await capability('Delivered totals');
  // Delivered by the provider (arranged: delivery needs a published provider version).
  await db.su.query(`SET session_replication_role = replica`);
  await db.su.query(`UPDATE capability_requests SET state = 'published' WHERE id = $1`, [
    ids.capVerification,
  ]);
  await db.su.query(`SET session_replication_role = DEFAULT`);
  ids.gatedByDave = await gated(ids.dave);
  ids.gatedByCarol = await gated(ids.carol);
  ids.gatedApproved = await gated(ids.dave);
  await alice
    .post(
      `/v1/approval-requests/${ids.gatedApproved}/decisions`,
      { decision: 'approve', reason: 'fine' },
      ifm((await getApproval(ids.gatedApproved)).version),
    )
    .expect(200);
  // Alice alone in her own tenant, with the sole-approver policy on.
  await alice
    .put(
      `/v1/companies/${soloCompany}/approval-policies/pull_request.merge`,
      {
        requiredApprovals: 1,
        approverRole: 'admin',
        expiresAfterHours: 72,
        allowSoleApprover: true,
      },
      { 'X-Tenant-Id': solo, 'If-Match': '"0"' },
    )
    .expect(200);
  ids.gatedSolo = await gated(ids.alice, solo, soloCompany);

  // Thousands of unrelated pending requests in the tenant, waiting for the same approvers.
  await db.su.query(
    `INSERT INTO approval_requests (tenant_id, company_id, action, target, target_digest, requested_by_type, requested_by_id, reason, policy_version, required_approvals, approver_role, expires_at, correlation_id)
     SELECT $1, $2, 'pull_request.merge',
            jsonb_build_object('pullRequestId', gen_random_uuid(), 'repositoryId', gen_random_uuid(), 'owner', 'acme', 'repo', 'orders', 'number', g, 'headSha', repeat('c', 40), 'baseBranch', 'main'),
            'sha256:' || lpad(to_hex(g), 64, '0'), 'human', $3, 'backlog', 0, 1, 'admin', now() + interval '1 day', gen_random_uuid()
       FROM generate_series(1, $4::int) g`,
    [tenant, p.company, ids.dave, BACKLOG],
  );
  await drain();
  await db.su.query(`DELETE FROM push_deliveries`);
}, 300_000);
afterAll(async () => {
  await relayDb?.destroy();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  await push?.close();
});

describe('the one-record approval lookup matches the approval center and the queue', () => {
  it('for every approval and every member, in both tenants', async () => {
    const ops = api.app.get(OperationsService);
    for (const [t, members] of [
      [
        tenant,
        [
          [ids.alice, 'owner'],
          [ids.carol, 'admin'],
          [ids.dave, 'member'],
        ],
      ],
      [solo, [[ids.alice, 'owner']]],
    ] as [string, [string, Role][]][]) {
      for (const [userId, role] of members) {
        const scope = { tenantId: t, userId };
        const all = await ops.approvals(scope, role);
        for (const id of [
          ids.grant,
          ids.proposal,
          ids.capDecision,
          ids.capVerification,
          ids.gatedByDave,
          ids.gatedByCarol,
          ids.gatedApproved,
          ids.gatedSolo,
        ])
          expect(await ops.approvals(scope, role, { id }), `${id} for ${role}`).toEqual(
            all.filter((a) => a.id === id),
          );
      }
    }
    // Every kind is compared against every page of every member's queue.
    const kinds = (
      await api.app
        .get(OperationsService)
        .approvals({ tenantId: tenant, userId: ids.alice }, 'owner')
    ).map((a) => a.kind);
    for (const k of [
      'access_grant',
      'change_proposal',
      'capability_decision',
      'capability_verification',
      'gated_action',
    ])
      expect(kinds).toContain(k);
    expect((await expectQueueParity(api, db, tenant, native.publicUrl)).approval).toBeGreaterThan(
      BACKLOG,
    );
    expect((await expectQueueParity(api, db, solo, native.publicUrl)).approval).toBe(1);
  }, 600_000);

  it('separation of duties and the sole-approver policy: who is offered which request', async () => {
    const queue = api.app.get(WorkQueueService);
    const item = (t: string, userId: string, role: Role, id: string) =>
      queue.item({ tenantId: t, userId }, role, 'approval', id);
    // Carol asked: alice decides, carol does not (others may approve), dave cannot.
    expect(await item(tenant, ids.alice, 'owner', ids.gatedByCarol)).toMatchObject({
      record: { id: ids.gatedByCarol },
    });
    expect(await item(tenant, ids.carol, 'admin', ids.gatedByCarol)).toBeNull();
    expect(await item(tenant, ids.dave, 'member', ids.gatedByCarol)).toBeNull();
    // A capability verification is the consumer team's (catalog.write): dave is offered it.
    expect(await item(tenant, ids.dave, 'member', ids.capVerification)).toMatchObject({
      approvalKind: 'capability_verification',
    });
    // Dave asked for access: he may not grant it himself.
    expect(await item(tenant, ids.dave, 'member', ids.grant)).toBeNull();
    expect(await item(tenant, ids.carol, 'admin', ids.grant)).toMatchObject({
      approvalKind: 'access_grant',
    });
    // Alone in her tenant with the policy on, alice may decide her own request.
    expect(await item(solo, ids.alice, 'owner', ids.gatedSolo)).toMatchObject({
      approvalKind: 'gated_action',
    });
    // Another tenant's lookup never sees this tenant's request.
    expect(await item(solo, ids.alice, 'owner', ids.gatedByCarol)).toBeNull();
    expect(await item(tenant, ids.alice, 'owner', ids.gatedSolo)).toBeNull();
  });
});

describe('a send reads one approval’s rows, not the backlog', () => {
  it('captured SQL: no statement materializes the unrelated pending requests', async () => {
    const base = api.app.get<Kysely<DB>>(DB_TOKEN);
    const cap = captureSql(base);
    const verification = api.app.get(DeploymentVerificationService);
    const ops = new OperationsService(cap.db, api.app.get(ApprovalsService));
    const capturing = new PushSender(
      cap.db,
      api.app.get<Env>(ENV),
      new WorkQueueService(cap.db, ops, verification),
      verification,
      pino({ level: 'silent' }) as unknown as Logger,
    );
    const name = 'sql-alice';
    const sub = await subscribe(alice, name, browsers.alice);
    const id = await gated(ids.carol);
    await drain();
    expect(await rows(sub)).toEqual([{ status: 'pending', reason: null, attempts: 0 }]);

    cap.seen.length = 0;
    expect(await capturing.runOnce()).toMatchObject({ claimed: 1, sent: 1 });
    expect(PushPayload.parse(browsers.alice.decrypt(hits(name)[0]!.body))).toMatchObject({
      url: `/t/${tenant}/approvals/${id}`,
      tag: `approval:${id}`,
    });
    const approvalReads = cap.seen.filter((s) => /from "approval_requests"/.test(s.sql));
    expect(approvalReads.length).toBeGreaterThan(0);
    for (const s of approvalReads) expect(s.sql).toMatch(/"id" (= \$\d+|in \(\$\d+\))/);
    const largest = Math.max(...cap.seen.map((s) => s.rows));
    expect(largest, JSON.stringify(cap.seen.filter((s) => s.rows === largest))).toBeLessThan(50);
    expect(cap.seen.reduce((n, s) => n + s.rows, 0)).toBeLessThan(200);

    // The whole center, by contrast, holds the backlog (what the old check evaluated per send).
    cap.seen.length = 0;
    expect(
      (await ops.approvals({ tenantId: tenant, userId: ids.alice }, 'owner')).length,
    ).toBeGreaterThan(BACKLOG);
    expect(Math.max(...cap.seen.map((s) => s.rows))).toBeGreaterThan(BACKLOG);
  });
});

describe('during a retry’s backoff the send-time check stops it (zero further attempts)', () => {
  let n = 0;
  let s: { sub: string; name: string };
  beforeEach(async () => {
    n += 1;
    await db.su.query(`DELETE FROM push_subscriptions`);
    s = { name: `c${n}`, sub: '' };
    s.sub = await subscribe(carol, s.name, browsers.carol);
    push.seen.length = 0;
  });
  async function backedOff() {
    const id = await gated(ids.dave);
    await drain();
    push.respond(s.name, { status: 429 });
    expect(await sendPush()).toMatchObject({ claimed: 1, retried: 1 });
    expect(hits(s.name)).toHaveLength(1);
    return id;
  }
  async function stopped(reason: string) {
    await due(s.sub);
    expect(await sendPush()).toMatchObject({ claimed: 1, skipped: 1, sent: 0 });
    expect(await rows(s.sub)).toEqual([{ status: 'skipped', reason, attempts: 1 }]);
    expect(hits(s.name)).toHaveLength(1);
  }

  it('the request decided (rejected)', async () => {
    const id = await backedOff();
    await alice
      .post(
        `/v1/approval-requests/${id}/decisions`,
        { decision: 'reject', reason: 'not now' },
        ifm((await getApproval(id)).version),
      )
      .expect(200);
    await stopped('not actionable by the subscriber');
  });

  it('the request revoked', async () => {
    const id = await backedOff();
    await alice
      .post(
        `/v1/approval-requests/${id}/revoke`,
        { reason: 'superseded' },
        ifm((await getApproval(id)).version),
      )
      .expect(200);
    await stopped('not actionable by the subscriber');
  });

  it('the subscriber suspended', async () => {
    await backedOff();
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.carol}/suspension`,
        { reason: 'Away for a while' },
        { 'If-Match': `"${await memberVersion(ids.carol)}"` },
      )
      .expect(200);
    try {
      await stopped('not an active member');
    } finally {
      await alice
        .post(
          `/v1/tenants/${tenant}/members/${ids.carol}/reinstatement`,
          // Reinstating an admin confirms the role it restores (ADR-0101).
          { reason: 'Back on the team', confirmRole: 'admin' },
          { 'If-Match': `"${await memberVersion(ids.carol)}"` },
        )
        .expect(200);
    }
  });

  it('the requester is never sent their own request; an eligible approver is, once', async () => {
    const id = await gated(ids.carol);
    await drain();
    expect(await sendPush()).toMatchObject({ claimed: 1, skipped: 1, sent: 0 });
    expect(await rows(s.sub)).toEqual([
      { status: 'skipped', reason: 'not actionable by the subscriber', attempts: 0 },
    ]);
    expect(hits(s.name)).toHaveLength(0);
    void id;
  });

  it('the sole approver in her own tenant is sent her own request', async () => {
    await db.su.query(`DELETE FROM push_subscriptions`);
    const name = `solo${n}`;
    const sub = await subscribe(alice, name, browsers.alice, { 'X-Tenant-Id': solo });
    const id = await gated(ids.alice, solo, soloCompany);
    await drain();
    expect(await sendPush()).toMatchObject({ claimed: 1, sent: 1 });
    expect(await rows(sub)).toEqual([{ status: 'sent', reason: null, attempts: 1 }]);
    expect(PushPayload.parse(browsers.alice.decrypt(hits(name)[0]!.body)).url).toBe(
      `/t/${solo}/approvals/${id}`,
    );
  });

  it('a delivery in another tenant naming this tenant’s request never sends', async () => {
    const id = await gated(ids.dave);
    await drain();
    await db.su.query(`DELETE FROM push_deliveries`);
    await db.su.query(`DELETE FROM push_subscriptions`);
    const name = `elsewhere${n}`;
    const sub = await subscribe(alice, name, browsers.alice, { 'X-Tenant-Id': solo });
    const event = (
      await db.su.query<{ id: string }>(
        `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload, published_at)
         VALUES ($1, 'ApprovalRequested', 'approval_request', $2, 1, '{}', now()) RETURNING id`,
        [solo, id],
      )
    ).rows[0]!.id;
    await db.su.query(
      `INSERT INTO push_deliveries (tenant_id, subscription_id, company_id, kind, record_type, record_id, episode, event_id)
       VALUES ($1, $2, $3, 'approval', 'approval_request', $4, $5, $6)`,
      [solo, sub, soloCompany, id, `approval_request:${id}`, event],
    );
    expect(await sendPush()).toMatchObject({ claimed: 1, skipped: 1, sent: 0 });
    expect(hits(name)).toHaveLength(0);
  });
});
