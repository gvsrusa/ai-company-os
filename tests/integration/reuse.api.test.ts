import { generateKeyPairSync } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLocalJWKSet, jwtVerify } from 'jose';
import {
  AccessGrant,
  CapabilityRequest,
  ChangeProposal,
  InvitationCreated,
  RequirementTrace,
  ServiceCredentialIssued,
  TaskDetail,
  TaskTransitionResult,
} from '@aicos/contracts';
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

let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let nativeAnon: ApiClient;
let nativeAlice: ApiClient;
let nativeDave: ApiClient;
let nativeCarol: ApiClient;
let nativeBob: ApiClient;
let alice: ApiClient; // owner (provider decider)
let carol: ApiClient; // admin
let dave: ApiClient; // member (consumer team)
let bob: ApiClient; // other tenant
let p: Portfolio;
let h: Record<string, string>;

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
/** v2 removes `currency` from Order responses: breaking for consumers that read it. */
const ordersV2Breaking = () => {
  const c = ordersV1() as {
    components: { schemas: { Order: { required: string[]; properties: Record<string, unknown> } } };
  };
  c.components.schemas.Order.required = c.components.schemas.Order.required.filter(
    (r) => r !== 'currency',
  );
  delete c.components.schemas.Order.properties.currency;
  return c;
};

beforeAll(async () => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  process.env.SERVICE_TOKEN_SIGNING_KEY = privateKey
    .export({ type: 'pkcs8', format: 'pem' })
    .toString();
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  nativeAnon = client(native.publicUrl);
  nativeAlice = client(native.publicUrl, 'alice@alpha.test');
  nativeDave = client(native.publicUrl, 'dave@alpha.test');
  nativeCarol = client(native.publicUrl, 'carol@alpha.test');
  nativeBob = client(native.publicUrl, 'bob@beta.test');
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'reuse-tenant');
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
  await alice
    .post(
      `/v1/applications/${p.analyticsApp}/dependencies`,
      { interfaceVersionId: p.ordersV1, environment: 'staging' },
      h,
    )
    .expect(201);
});
afterAll(async () => {
  await stopNative(native?.child);
  await api.close();
  await db.drop();
});

describe('change impact and release gate (LIF-006, NFR-012)', () => {
  let proposal: ReturnType<typeof ChangeProposal.parse>;

  it('a breaking candidate names known consumers, creates migration tasks and never claims full coverage', async () => {
    proposal = ChangeProposal.parse(
      (
        await dave
          .at(native.publicUrl)
          .post(
            `/v1/interfaces/${p.ordersInterface}/change-proposals`,
            { semanticVersion: '2.0.0', contract: ordersV2Breaking() },
            h,
          )
          .expect(201)
      ).body,
    );
    await compareApiRead(
      nativeDave,
      dave,
      `/v1/interfaces/${p.ordersInterface}/change-proposals`,
      h,
    );
    await compareApiRead(nativeDave, dave, `/v1/change-proposals/${proposal.id}`, h);
    expect(proposal.compatibility).toBe('breaking');
    expect(proposal.findings.some((f) => f.rule === 'response-property-removed')).toBe(true);
    expect(proposal.knownConsumers).toHaveLength(1);
    const c = proposal.knownConsumers[0]!;
    expect(c).toMatchObject({
      consumerApplicationId: p.analyticsApp,
      owningProjectId: p.analyticsProject,
    });
    expect(c.migrationTaskId).toBeTruthy();
    const t = await db.su.query(
      `SELECT project_id, state, source, source_ref FROM tasks WHERE id = $1`,
      [c.migrationTaskId],
    );
    expect(t.rows[0]).toEqual({
      project_id: p.analyticsProject,
      state: 'proposed',
      source: 'change_proposal',
      source_ref: proposal.id,
    });
    expect(proposal.coverageNote).toMatch(/Only registered consumers are known/);
    expect(proposal.status).toBe('pending_review');
  });

  it('blocks publication until a different person approves exactly the reviewed content', async () => {
    const publish = (extra: Record<string, unknown> = {}, contract: unknown = ordersV2Breaking()) =>
      alice.at(native.publicUrl).post(
        `/v1/interfaces/${p.ordersInterface}/versions`,
        {
          semanticVersion: '2.0.0',
          environments: ['staging'],
          requiredScopes: [],
          contract,
          ...extra,
        },
        h,
      );
    expect((await publish().expect(409)).body.detail).toMatch(/breaking/);
    expect((await publish({ changeProposalId: proposal.id }).expect(409)).body.detail).toMatch(
      /pending review/,
    );
    // The proposer cannot approve; a member lacks the role.
    await nativeDave
      .post(
        `/v1/change-proposals/${proposal.id}/decision`,
        { decision: 'approved', reason: 'mine' },
        ifm(proposal.version),
      )
      .expect(403);
    const approved = ChangeProposal.parse(
      (
        await nativeAlice
          .post(
            `/v1/change-proposals/${proposal.id}/decision`,
            { decision: 'approved', reason: 'Analytics migrates first' },
            ifm(proposal.version),
          )
          .expect(200)
      ).body,
    );
    expect(approved.status).toBe('approved');
    // Stale decision after the approval.
    await nativeCarol
      .post(
        `/v1/change-proposals/${proposal.id}/decision`,
        { decision: 'rejected', reason: 'late' },
        ifm(proposal.version),
      )
      .expect(412);
    // Different content than what was reviewed.
    const tampered = ordersV2Breaking() as { info: { title: string } };
    tampered.info.title = 'Changed after review';
    expect(
      (await publish({ changeProposalId: proposal.id }, tampered).expect(409)).body.detail,
    ).toMatch(/differs/);
    await publish({ changeProposalId: proposal.id }).expect(201);
    expect(
      ChangeProposal.parse(
        (await dave.get(`/v1/change-proposals/${proposal.id}`, h).expect(200)).body,
      ).status,
    ).toBe('published');
  });

  it('the proposer cannot approve even as owner; compatible additions publish without a proposal', async () => {
    // Analytics migrates from 1.0.0 to 2.0.0 first: while it still pinned 1.0.0, an addition to
    // 2.0.0 would break it and be gated (ADR-0070).
    const v2 = await db.su.query<{ id: string }>(
      `SELECT id FROM interface_versions WHERE interface_id = $1 AND semantic_version = '2.0.0'`,
      [p.ordersInterface],
    );
    await db.su.query(
      `UPDATE dependency_edges SET retired_at = now() WHERE consumer_application_id = $1 AND interface_version_id = $2`,
      [p.analyticsApp, p.ordersV1],
    );
    await alice
      .post(
        `/v1/applications/${p.analyticsApp}/dependencies`,
        { interfaceVersionId: v2.rows[0]!.id, environment: 'staging' },
        h,
      )
      .expect(201);
    const add = ordersV2Breaking() as { paths: Record<string, unknown> };
    add.paths['/health'] = { get: { responses: { '200': { description: 'ok' } } } };
    const own = ChangeProposal.parse(
      (
        await alice
          .at(native.publicUrl)
          .post(
            `/v1/interfaces/${p.ordersInterface}/change-proposals`,
            { semanticVersion: '2.1.0', contract: add },
            h,
          )
          .expect(201)
      ).body,
    );
    expect(own.compatibility).toBe('compatible');
    expect(own.knownConsumers.every((k) => k.migrationTaskId === null)).toBe(true);
    await nativeAlice
      .post(
        `/v1/change-proposals/${own.id}/decision`,
        { decision: 'approved', reason: 'self' },
        ifm(own.version),
      )
      .expect(403);
    // A proposal id that is not exactly this change cannot be consumed by an ungated publish.
    const other = {
      ...(add as object),
      paths: { ...add.paths, '/ping': { get: { responses: { '200': { description: 'ok' } } } } },
    };
    await alice
      .at(native.publicUrl)
      .post(
        `/v1/interfaces/${p.ordersInterface}/versions`,
        {
          semanticVersion: '2.1.0',
          environments: ['staging'],
          requiredScopes: [],
          contract: other,
          changeProposalId: proposal.id,
        },
        h,
      )
      .expect(409);
    await alice
      .at(native.publicUrl)
      .post(
        `/v1/interfaces/${p.ordersInterface}/versions`,
        { semanticVersion: '2.1.0', environments: ['staging'], requiredScopes: [], contract: add },
        h,
      )
      .expect(201);
  });

  it('other tenants cannot see or decide proposals', async () => {
    await nativeBob.get(`/v1/change-proposals/${proposal.id}`, h).expect(404);
    await nativeBob.get(`/v1/interfaces/${p.ordersInterface}/change-proposals`, h).expect(404);
  });
});

describe('retries of create requests are safe (Idempotency-Key)', () => {
  it('replays the same capability request instead of creating a duplicate; a changed body is refused', async () => {
    const key = `cap-${Date.now()}`;
    const body = {
      requesterProjectId: p.analyticsProject,
      consumerApplicationId: p.analyticsApp,
      providerApplicationId: p.commerceApp,
      title: 'Idempotent request',
      requestedOutcome: 'x',
      acceptanceCriteria: ['y'],
      gapEvidence: 'z',
      targetEnvironment: 'staging',
      dataClassification: 'internal',
    };
    const first = await dave
      .post(`/v1/companies/${p.company}/capability-requests`, body, {
        ...h,
        'Idempotency-Key': key,
      })
      .expect(201);
    const again = await dave
      .post(`/v1/companies/${p.company}/capability-requests`, body, {
        ...h,
        'Idempotency-Key': key,
      })
      .expect(201);
    expect(again.body.id).toBe(first.body.id);
    const n = await db.su.query(
      `SELECT count(*)::int AS n FROM capability_requests WHERE title = 'Idempotent request'`,
    );
    expect(n.rows[0].n).toBe(1);
    await dave
      .post(
        `/v1/companies/${p.company}/capability-requests`,
        { ...body, title: 'Changed' },
        { ...h, 'Idempotency-Key': key },
      )
      .expect(422);
  });
});

describe('access grants and service tokens (LIF-007, INT-010, SEC-010)', () => {
  let grant: ReturnType<typeof AccessGrant.parse>;
  let cred: ReturnType<typeof ServiceCredentialIssued.parse>;
  const op = 'GET /orders/{orderId}';

  it('only published operations can be requested, and the requester cannot approve', async () => {
    await nativeDave
      .post(
        '/v1/access-grants',
        {
          consumerApplicationId: p.analyticsApp,
          interfaceId: p.ordersInterface,
          environment: 'staging',
          operations: ['DELETE /orders'],
          justification: 'x',
        },
        h,
      )
      .expect(400);
    await nativeDave
      .post(
        '/v1/access-grants',
        {
          consumerApplicationId: p.analyticsApp,
          interfaceId: p.ordersInterface,
          environment: 'production',
          operations: [op],
          justification: 'x',
        },
        h,
      )
      .expect(400);
    grant = AccessGrant.parse(
      (
        await nativeDave
          .post(
            '/v1/access-grants',
            {
              consumerApplicationId: p.analyticsApp,
              interfaceId: p.ordersInterface,
              environment: 'staging',
              operations: [op],
              justification: 'Order lookups for insights',
            },
            h,
          )
          .expect(201)
      ).body,
    );
    expect(grant.status).toBe('requested');
    await nativeDave
      .post(
        `/v1/access-grants/${grant.id}/decision`,
        { decision: 'approved', reason: 'mine', expiresInDays: 30 },
        ifm(grant.version),
      )
      .expect(403);
    grant = AccessGrant.parse(
      (
        await nativeAlice
          .post(
            `/v1/access-grants/${grant.id}/decision`,
            { decision: 'approved', reason: 'Read-only lookups', expiresInDays: 30 },
            ifm(grant.version),
          )
          .expect(200)
      ).body,
    );
    expect(grant.status).toBe('approved');
    expect(grant.expiresAt).toBeTruthy();
    for (const application of [p.analyticsApp, p.commerceApp]) {
      const result = await compareApiRead(
        nativeDave,
        dave,
        `/v1/applications/${application}/access-grants`,
        h,
      );
      expect(result.items).toContainEqual(grant);
    }
  });

  it('shares request replay and serializes two decisions on the same version', async () => {
    const body = {
      consumerApplicationId: p.analyticsApp,
      interfaceId: p.ordersInterface,
      environment: 'staging',
      operations: [op, op],
      justification: 'Concurrent review',
    };
    const headers = { ...h, 'Idempotency-Key': 'grant-review-race' };
    const created = await nativeDave.post('/v1/access-grants', body, headers).expect(201);
    const original = await dave.post('/v1/access-grants', body, headers).expect(201);
    expect(original.body).toEqual(created.body);
    const path = `/v1/access-grants/${created.body.id}/decision`;
    const decisions = await Promise.all(
      [nativeAlice, carol].map((c) =>
        c.post(path, { decision: 'rejected', reason: 'Reviewed' }, ifm(created.body.version)),
      ),
    );
    expect(decisions.map((r) => r.status).sort()).toEqual([200, 412]);
    const stale = decisions.find((r) => r.status === 412)!;
    expect(stale.headers.etag).toBe('"2"');
  });

  it('a deployed app exchanges its own credential for a short-lived token scoped to the grant', async () => {
    await nativeDave
      .post(`/v1/applications/${p.analyticsApp}/service-credentials`, { environment: 'staging' }, h)
      .expect(403);
    cred = ServiceCredentialIssued.parse(
      (
        await nativeAlice
          .post(
            `/v1/applications/${p.analyticsApp}/service-credentials`,
            { environment: 'staging' },
            h,
          )
          .expect(201)
      ).body,
    );
    const stored = await db.su.query(
      `SELECT row_to_json(c)::text AS j FROM service_credentials c WHERE id = $1`,
      [cred.id],
    );
    expect(stored.rows[0].j).not.toContain(cred.clientSecret);

    const req = (extra: Record<string, unknown> = {}) =>
      nativeAnon.post('/v1/service-tokens', {
        grant_type: 'client_credentials',
        client_id: cred.clientId,
        client_secret: cred.clientSecret,
        audience: `interface:${p.ordersInterface}`,
        ...extra,
      });
    const tok = (await req().expect(200)).body as {
      access_token: string;
      expires_in: number;
      scope: string;
    };
    expect(tok.expires_in).toBe(300);
    const jwks = await compareApiRead(
      nativeAnon,
      api.anon,
      '/.well-known/aicos-service-jwks.json',
      {},
    );
    const { payload } = await jwtVerify(tok.access_token, createLocalJWKSet(jwks), {
      issuer: 'aicos',
      audience: `interface:${p.ordersInterface}`,
    });
    expect(payload).toMatchObject({
      sub: `application:${p.analyticsApp}`,
      scope: 'GET+/orders/{orderId}',
      env: 'staging',
    });
    expect(payload.exp! - payload.iat!).toBe(300);

    await req({ client_secret: 'wrong-secret-wrong-secret-wrong' }).expect(401);
    await req({ scope: 'DELETE+/orders' }).expect(403);
    await req({ audience: `interface:${p.analyticsApp}` }).expect(401);

    // A second credential, revoked, stops minting at once; the list never shows secrets.
    const spare = ServiceCredentialIssued.parse(
      (
        await nativeAlice
          .post(
            `/v1/applications/${p.analyticsApp}/service-credentials`,
            { environment: 'staging' },
            h,
          )
          .expect(201)
      ).body,
    );
    await nativeDave.post(`/v1/service-credentials/${spare.id}/revoke`, {}, h).expect(403);
    await nativeAlice.post(`/v1/service-credentials/${spare.id}/revoke`, {}, h).expect(200);
    await nativeAlice.post(`/v1/service-credentials/${spare.id}/revoke`, {}, h).expect(409);
    await nativeAnon
      .post('/v1/service-tokens', {
        grant_type: 'client_credentials',
        client_id: spare.clientId,
        client_secret: spare.clientSecret,
        audience: `interface:${p.ordersInterface}`,
      })
      .expect(401);
    const list = (await compareApiRead(
      nativeDave,
      dave,
      `/v1/applications/${p.analyticsApp}/service-credentials`,
      h,
    )) as { items: { id: string; revokedAt: string | null }[] };
    expect(list.items.find((c) => c.id === spare.id)?.revokedAt).toBeTruthy();
    expect(JSON.stringify(list)).not.toContain(spare.clientSecret);
    await req().expect(200);
  });

  it('revocation and expiry stop token issuance immediately', async () => {
    await nativeDave.post(`/v1/access-grants/${grant.id}/revoke`, { reason: 'no' }, h).expect(403);
    await nativeAlice
      .post(`/v1/access-grants/${grant.id}/revoke`, { reason: 'Project ended' }, h)
      .expect(200);
    await nativeAnon
      .post('/v1/service-tokens', {
        grant_type: 'client_credentials',
        client_id: cred.clientId,
        client_secret: cred.clientSecret,
        audience: `interface:${p.ordersInterface}`,
      })
      .expect(401);
  });

  it('other tenants see nothing', async () => {
    await nativeBob.get(`/v1/applications/${p.analyticsApp}/access-grants`, h).expect(404);
    await nativeBob
      .post(
        `/v1/access-grants/${grant.id}/decision`,
        { decision: 'approved', reason: 'x', expiresInDays: 1 },
        ifm(grant.version),
      )
      .expect(404);
  });
});

describe('capability requests (CAP-001..011)', () => {
  let blocked: string;
  let cr: ReturnType<typeof CapabilityRequest.parse>;
  const body = () => ({
    requesterProjectId: p.analyticsProject,
    consumerApplicationId: p.analyticsApp,
    providerApplicationId: p.commerceApp,
    title: 'Refund totals per order',
    requestedOutcome: 'Orders expose refundedCents so insights can show net revenue.',
    acceptanceCriteria: ['GET /orders/{orderId} returns refundedCents'],
    inspectedVersionIds: [p.ordersV1],
    gapEvidence: 'Order schema in 1.0.0 has no refund information.',
    targetEnvironment: 'staging',
    dataClassification: 'internal',
    blockedTaskIds: [blocked],
  });
  const act = (who: ApiClient, action: string, extra: Record<string, unknown> = {}) =>
    who.post(
      `/v1/capability-requests/${cr.id}/actions`,
      { action, reason: `${action} step`, ...extra },
      ifm(cr.version),
    );
  const taskState = async (id: string) =>
    (await db.su.query(`SELECT state FROM tasks WHERE id = $1`, [id])).rows[0].state as string;

  it('a consumer team cannot point its tasks at the provider’s repository (CAP-006)', async () => {
    const repo = (
      await alice
        .post(
          `/v1/applications/${p.commerceApp}/repositories`,
          { url: 'https://github.com/acme-demo/commerce-orders.git' },
          h,
        )
        .expect(201)
    ).body.id as string;
    const r = await dave
      .post(
        `/v1/projects/${p.analyticsProject}/tasks`,
        { title: 'Patch commerce', repositoryId: repo },
        h,
      )
      .expect(403);
    expect(r.body.detail).toMatch(/capability request/);
    await alice
      .post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'Own repo', repositoryId: repo }, h)
      .expect(201);
  });

  it('submission resolves the provider team from the catalog and blocks the consumer task', async () => {
    blocked = (
      await dave
        .post(`/v1/projects/${p.analyticsProject}/tasks`, { title: 'Show net revenue' }, h)
        .expect(201)
    ).body.id as string;
    await nativeDave
      .post(
        `/v1/companies/${p.company}/capability-requests`,
        { ...body(), inspectedVersionIds: [p.analyticsApp] },
        h,
      )
      .expect(400);
    await nativeDave
      .post(
        `/v1/companies/${p.company}/capability-requests`,
        { ...body(), requesterProjectId: p.commerceProject },
        h,
      )
      .expect(403);
    cr = CapabilityRequest.parse(
      (
        await nativeDave
          .post(`/v1/companies/${p.company}/capability-requests`, body(), h)
          .expect(201)
      ).body,
    );
    expect(cr).toMatchObject({ state: 'submitted', providerProjectId: p.commerceProject });
    expect(cr.blockedTasks).toEqual([{ id: blocked, title: 'Show net revenue', state: 'blocked' }]);
  });

  it('the requester cannot make provider decisions; illegal transitions conflict', async () => {
    await act(nativeDave, 'accept').expect(403);
    await act(nativeAlice, 'submit_review').expect(409);
    cr = CapabilityRequest.parse((await act(nativeAlice, 'triage').expect(200)).body);
    await act(nativeAlice, 'start').expect(409);
    cr = CapabilityRequest.parse((await act(nativeAlice, 'accept').expect(200)).body);
    expect(cr.state).toBe('accepted');
    expect(cr.providerTaskId).toBeTruthy();
    const pt = await db.su.query(`SELECT project_id, source, source_ref FROM tasks WHERE id = $1`, [
      cr.providerTaskId,
    ]);
    expect(pt.rows[0]).toEqual({
      project_id: p.commerceProject,
      source: 'capability_request',
      source_ref: cr.id,
    });
    const dep = await db.su.query(
      `SELECT 1 FROM task_dependencies WHERE task_id = $1 AND depends_on_task_id = $2`,
      [blocked, cr.providerTaskId],
    );
    expect(dep.rowCount).toBe(1);
    expect(await taskState(blocked)).toBe('blocked');
    // The edge belongs to the request (CAP-005): it is released by delivery, not removed by hand.
    const del = await dave
      .delete(`/v1/tasks/${blocked}/dependencies/${cr.providerTaskId}`, h)
      .expect(409);
    expect(del.body.detail).toMatch(/capability request/);
  });

  it('delivery needs a published provider version and evidence, and releases the consumer task', async () => {
    cr = CapabilityRequest.parse((await act(nativeAlice, 'start').expect(200)).body);
    cr = CapabilityRequest.parse((await act(nativeAlice, 'submit_review').expect(200)).body);
    const ev = (
      await db.su.query(`SELECT id FROM evidence_records WHERE subject_id = $1`, [p.ordersV1])
    ).rows[0].id as string;
    const deliver = (who: ApiClient, versionId: string) =>
      who.post(
        `/v1/capability-requests/${cr.id}/delivery`,
        { interfaceVersionId: versionId, providerEvidenceIds: [ev], reason: 'Published' },
        ifm(cr.version),
      );
    await deliver(client(native.publicUrl, 'dave@alpha.test'), p.ordersV1).expect(403);
    await deliver(nativeAlice, cr.id).expect(400);
    // Evidence that is not about the provider's work (the consumer's dependency declaration) is refused.
    const consumerEv = (
      await db.su.query(
        `SELECT id FROM evidence_records WHERE evidence_type = 'declaration' LIMIT 1`,
      )
    ).rows[0].id as string;
    await nativeAlice
      .post(
        `/v1/capability-requests/${cr.id}/delivery`,
        { interfaceVersionId: p.ordersV1, providerEvidenceIds: [consumerEv], reason: 'x' },
        ifm(cr.version),
      )
      .expect(400);
    // The provider team's work is in review (a run's job): the delivery accepts it with a
    // workflow receipt (ADR-0073), seen the same through task detail and requirement trace.
    const providerTask = cr.providerTaskId!;
    for (const st of ['ready', 'running', 'in_review'])
      await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1 AND state <> $2`, [
        providerTask,
        st,
      ]);
    const before = TaskDetail.parse(
      (await alice.get(`/v1/tasks/${providerTask}`, h).expect(200)).body,
    );
    cr = CapabilityRequest.parse((await deliver(nativeAlice, p.ordersV1).expect(200)).body);
    expect(cr.state).toBe('published');
    expect(await taskState(blocked)).toBe('ready');
    const d = TaskDetail.parse((await alice.get(`/v1/tasks/${providerTask}`, h).expect(200)).body);
    const aliceId = (await alice.get('/v1/me').expect(200)).body.id as string;
    expect(d.task.state).toBe('accepted');
    expect(d.acceptance).toMatchObject({
      kind: 'workflow',
      acceptedBy: aliceId,
      taskVersion: before.task.version,
      acceptanceCriteria: before.task.acceptanceCriteria,
      reviewBasis: null,
      evidenceBasis: 'not_stated',
      pullRequestSelection: 'not_stated',
    });
    const req = (
      await alice
        .post(`/v1/projects/${p.commerceProject}/requirements`, { statement: 'Refunds' }, h)
        .expect(201)
    ).body.id as string;
    await alice
      .post(`/v1/requirements/${req}/links`, { subjectType: 'task', subjectId: providerTask }, h)
      .expect(201);
    const trace = RequirementTrace.parse(
      (await alice.get(`/v1/requirements/${req}/trace`, h).expect(200)).body,
    );
    expect(trace.tasks[0]!.acceptance).toMatchObject({
      kind: 'workflow',
      acceptedBy: aliceId,
      taskVersion: before.task.version,
      evidenceBasis: 'not_stated',
    });
    const n = await db.su.query(`SELECT 1 FROM task_acceptance_receipts WHERE task_id = $1`, [
      providerTask,
    ]);
    expect(n.rowCount).toBe(1);
  });

  it('only a passing consumer verification by someone other than the deliverer closes the request', async () => {
    const verify = (who: ApiClient, result: string) =>
      who.post(
        `/v1/capability-requests/${cr.id}/verification`,
        {
          result,
          reason: `consumer ${result}`,
          evidence: { origin: 'ci:analytics-contract-tests', summary: { tests: 4 } },
        },
        ifm(cr.version),
      );
    await verify(nativeAlice, 'passed').expect(403);
    cr = CapabilityRequest.parse((await verify(nativeDave, 'failed').expect(200)).body);
    expect(cr.state).toBe('published');
    cr = CapabilityRequest.parse((await verify(nativeDave, 'passed').expect(200)).body);
    expect(cr.state).toBe('verified_closed');
    expect(cr.decisions.map((d) => d.kind)).toEqual([
      'submitted',
      'triage',
      'accepted',
      'provider_started',
      'provider_review',
      'published',
      'consumer_integration',
      'consumer_failed',
      'consumer_integration',
      'verified_closed',
    ]);
    await nativeDave
      .post(`/v1/capability-requests/${cr.id}/escalation`, { reason: 'late' }, h)
      .expect(409);
  });

  it('a rejection keeps consumer work blocked; an admin requester still cannot decide their own request', async () => {
    const t = (
      await dave
        .post(`/v1/projects/${p.analyticsProject}/tasks`, { title: 'Another' }, h)
        .expect(201)
    ).body.id as string;
    blocked = t;
    cr = CapabilityRequest.parse(
      (await carol.post(`/v1/companies/${p.company}/capability-requests`, body(), h).expect(201))
        .body,
    );
    await act(nativeCarol, 'triage').expect(403);
    await act(nativeAlice, 'reject').expect(409); // decisions are made after triage
    cr = CapabilityRequest.parse((await act(nativeAlice, 'triage').expect(200)).body);
    // An alternative must be a version of the provider application; clarifications come from the requester.
    await act(nativeAlice, 'alternative', { alternativeVersionId: p.analyticsApp }).expect(400);
    cr = CapabilityRequest.parse((await act(nativeAlice, 'clarify').expect(200)).body);
    await act(nativeAlice, 'clarified').expect(403);
    cr = CapabilityRequest.parse((await act(nativeCarol, 'clarified').expect(200)).body);
    cr = CapabilityRequest.parse((await act(nativeAlice, 'reject').expect(200)).body);
    expect(cr.state).toBe('rejected');
    expect(await taskState(t)).toBe('blocked');
    const esc = CapabilityRequest.parse(
      (
        await nativeDave
          .post(`/v1/capability-requests/${cr.id}/escalation`, { reason: 'Needed for Q3' }, h)
          .expect(200)
      ).body,
    );
    expect(esc.escalatedAt).toBeTruthy();
    expect(esc.state).toBe('rejected');
  });

  it('a delivery leaves a consumer task blocked while another of its dependencies is open (ORG-003)', async () => {
    const mk = async (title: string) =>
      (await dave.post(`/v1/projects/${p.analyticsProject}/tasks`, { title }, h).expect(201)).body
        .id as string;
    const prereq = await mk('Prepare analytics schema');
    const t = await mk('Show refunds per order');
    await dave
      .post(`/v1/tasks/${t}/dependencies`, { dependsOnTaskId: prereq, reason: 'schema first' }, h)
      .expect(201);
    blocked = t;
    let c = CapabilityRequest.parse(
      (
        await dave
          .post(
            `/v1/companies/${p.company}/capability-requests`,
            { ...body(), title: 'Refund totals (held)' },
            h,
          )
          .expect(201)
      ).body,
    );
    expect(await taskState(t)).toBe('blocked');
    const step = async (action: string) =>
      (c = CapabilityRequest.parse(
        (
          await alice
            .post(
              `/v1/capability-requests/${c.id}/actions`,
              { action, reason: action },
              ifm(c.version),
            )
            .expect(200)
        ).body,
      ));
    for (const a of ['triage', 'accept', 'start', 'submit_review']) await step(a);
    const ev = (
      await db.su.query(`SELECT id FROM evidence_records WHERE subject_id = $1`, [p.ordersV1])
    ).rows[0].id as string;
    c = CapabilityRequest.parse(
      (
        await nativeAlice
          .post(
            `/v1/capability-requests/${c.id}/delivery`,
            { interfaceVersionId: p.ordersV1, providerEvidenceIds: [ev], reason: 'Published' },
            ifm(c.version),
          )
          .expect(200)
      ).body,
    );
    expect(c.state).toBe('published');
    // The prerequisite is still open: the consumer task is not released past it.
    expect(await taskState(t)).toBe('blocked');
    const held = c.decisions.find((d) => d.kind === 'consumer_task_held');
    expect(held?.reason).toContain(prereq);
    const audit = await db.su.query(
      `SELECT 1 FROM audit_events WHERE action = 'capability_request.consumer_task_held' AND resource_id = $1`,
      [c.id],
    );
    expect(audit.rowCount).toBe(1);
    // Accepting the prerequisite lists the held task as unblocked: the delivered request's
    // provider task no longer holds it (as releaseBlocked decided). Nothing moves by itself.
    for (const s of ['ready', 'running', 'in_review'])
      await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1 AND state <> $2`, [prereq, s]);
    const pre = (await dave.get(`/v1/tasks/${prereq}`, h).expect(200)).body.task;
    const accepted = TaskTransitionResult.parse(
      (
        await alice
          .post(
            `/v1/tasks/${prereq}/transitions`,
            { to: 'accepted', reason: 'schema ready' },
            ifm(pre.version),
          )
          .expect(200)
      ).body,
    );
    expect(accepted.unblockedDependents.map((x) => x.taskId)).toEqual([t]);
    expect(await taskState(t)).toBe('blocked');
  });

  it('other tenants cannot read or act on requests', async () => {
    await bob.get(`/v1/capability-requests/${cr.id}`, h).expect(404);
    await bob.get(`/v1/companies/${p.company}/capability-requests`, h).expect(404);
    await bob
      .post(
        `/v1/capability-requests/${cr.id}/actions`,
        { action: 'cancel', reason: 'x' },
        ifm(cr.version),
      )
      .expect(404);
  });
});
