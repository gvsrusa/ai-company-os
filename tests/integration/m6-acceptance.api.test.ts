import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ApprovalList,
  AuditEventPage,
  CapabilityRequest,
  ChangeProposal,
  InvitationCreated,
  OperationsSummary,
  ReconciliationResult,
} from '@aicos/contracts';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { ordersV1, seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';

/**
 * M6 acceptance (PRD §20, journeys 19.4–19.6): two applications, a breaking provider change and a
 * missing capability, run end to end through the public API with a real Temporal worker. The
 * model is the TEST-ONLY scripted adapter so that usage attribution is exact; everything else is
 * the production code path.
 */
let native: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
let db: TestDatabase;
let api: RustTestApi;
let worker: TestWorker;
let alice: ApiClient; // owner — provider team decisions
let carol: ApiClient; // admin — independent approver
let dave: ApiClient; // member — consumer team
let bob: ApiClient; // other tenant
let p: Portfolio;
let h: Record<string, string>;
let tenant: string;
const taskQueue = `m6-${randomUUID()}`;
const model = new ScriptedModel(() => ({
  content: 'Added refundedCents to the Order schema and its tests.',
  promptTokens: 300,
  completionTokens: 45,
}));
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

type Order = { required: string[]; properties: Record<string, unknown> };
const contract = (mutate: (order: Order) => void) => {
  const c = ordersV1() as { components: { schemas: { Order: Order } } };
  mutate(c.components.schemas.Order);
  return c;
};
const v2 = () =>
  contract((o) => {
    o.required = o.required.filter((r) => r !== 'currency');
    delete o.properties.currency;
  });
const v21 = () =>
  contract((o) => {
    o.required = o.required.filter((r) => r !== 'currency');
    delete o.properties.currency;
    o.properties.refundedCents = { type: 'integer' };
  });

const approvals = async (who: ApiClient) => {
  const rust =
    who === alice
      ? rustAlice
      : client(native.publicUrl, who === carol ? 'carol@alpha.test' : 'dave@alpha.test');
  const path = `/v1/tenants/${tenant}/approvals`;
  const [reference, result] = await Promise.all(
    [who, rust].map((user) => user.get(path).expect(200)),
  );
  expect(result.text).toBe(reference.text);
  expect(result.headers.etag).toBe(reference.headers.etag);
  return ApprovalList.parse(result.body).items;
};
const taskState = async (id: string) =>
  (await db.su.query(`SELECT state FROM tasks WHERE id = $1`, [id])).rows[0].state as string;

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  api = await startRustApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, () => model);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'm6-acceptance');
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
  await dave
    .post(
      `/v1/applications/${p.analyticsApp}/dependencies`,
      { interfaceVersionId: p.ordersV1, environment: 'staging' },
      h,
    )
    .expect(201);
}, 60_000);
afterAll(async () => {
  await stopNative(native?.child);
  await worker.stop();
  await api.close();
  await db.drop();
});

describe('M6 acceptance: breaking change and missing capability across two teams', () => {
  let proposal: ReturnType<typeof ChangeProposal.parse>;
  let cr: ReturnType<typeof CapabilityRequest.parse>;
  let migrationTask: string;

  it('1. a breaking provider change is assessed, routed to the consumer team and held for approval', async () => {
    proposal = ChangeProposal.parse(
      (
        await carol
          .post(
            `/v1/interfaces/${p.ordersInterface}/change-proposals`,
            { semanticVersion: '2.0.0', contract: v2() },
            h,
          )
          .expect(201)
      ).body,
    );
    expect(proposal.compatibility).toBe('breaking');
    migrationTask = proposal.knownConsumers[0]?.migrationTaskId ?? '';
    expect(migrationTask).not.toBe('');
    const pending = await approvals(alice);
    expect(pending).toContainEqual(
      expect.objectContaining({ kind: 'change_proposal', id: proposal.id, canDecide: true }),
    );
    expect((await approvals(carol)).find((a) => a.id === proposal.id)?.canDecide).toBe(false); // proposer
    expect((await approvals(dave)).find((a) => a.id === proposal.id)?.canDecide).toBe(false); // member
    await alice
      .post(
        `/v1/interfaces/${p.ordersInterface}/versions`,
        { semanticVersion: '2.0.0', environments: ['staging'], requiredScopes: [], contract: v2() },
        h,
      )
      .expect(409);
    proposal = ChangeProposal.parse(
      (
        await alice
          .post(
            `/v1/change-proposals/${proposal.id}/decision`,
            { decision: 'approved', reason: 'Analytics migration task exists' },
            ifm(proposal.version),
          )
          .expect(200)
      ).body,
    );
    await carol
      .post(
        `/v1/interfaces/${p.ordersInterface}/versions`,
        {
          semanticVersion: '2.0.0',
          environments: ['staging'],
          requiredScopes: [],
          contract: v2(),
          changeProposalId: proposal.id,
        },
        h,
      )
      .expect(201);
  });

  it('2. the consumer team finds a missing capability and asks the owning team; its migration is blocked', async () => {
    cr = CapabilityRequest.parse(
      (
        await dave
          .post(
            `/v1/companies/${p.company}/capability-requests`,
            {
              requesterProjectId: p.analyticsProject,
              consumerApplicationId: p.analyticsApp,
              providerApplicationId: p.commerceApp,
              title: 'Refund totals per order',
              requestedOutcome: 'Insights can show net revenue per order.',
              acceptanceCriteria: ['Order responses include refundedCents'],
              inspectedVersionIds: [p.ordersV1],
              gapEvidence: 'Neither 1.0.0 nor 2.0.0 exposes refunds.',
              targetEnvironment: 'staging',
              dataClassification: 'internal',
              blockedTaskIds: [migrationTask],
            },
            h,
          )
          .expect(201)
      ).body,
    );
    expect(await taskState(migrationTask)).toBe('blocked');
    // The consumer team cannot fix it in the provider's repository.
    const repo = (
      await alice
        .post(
          `/v1/applications/${p.commerceApp}/repositories`,
          { url: 'https://github.com/acme-demo/m6-commerce.git' },
          h,
        )
        .expect(201)
    ).body.id as string;
    await dave
      .post(
        `/v1/projects/${p.analyticsProject}/tasks`,
        { title: 'Add refunds myself', repositoryId: repo },
        h,
      )
      .expect(403);
  });

  it('3. the provider team accepts, an agent does the provider work, and usage is attributed to the provider project', async () => {
    for (const action of ['triage', 'accept'])
      cr = CapabilityRequest.parse(
        (
          await alice
            .post(
              `/v1/capability-requests/${cr.id}/actions`,
              { action, reason: action },
              ifm(cr.version),
            )
            .expect(200)
        ).body,
      );
    const providerTask = cr.providerTaskId ?? '';
    await alice
      .put(
        `/v1/companies/${p.company}/execution-policy`,
        {
          allowedTools: ['task_details'],
          allowedModelRoutes: ['test:scripted'],
          maxSteps: 3,
          maxToolCalls: 2,
          maxTotalTokens: 50_000,
          maxDurationSeconds: 120,
        },
        ifm(0),
      )
      .expect(200);
    const agent = (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug: 'provider-dev',
            name: 'Pat',
            roleTitle: 'Backend engineer',
            instructions: 'Implement provider changes.',
            allowedTools: ['task_details'],
            modelRoute: 'test:scripted',
          },
          h,
        )
        .expect(201)
    ).body.id as string;
    await alice
      .post(
        `/v1/tasks/${providerTask}/transitions`,
        { to: 'ready', reason: 'accepted from capability request' },
        ifm(1),
      )
      .expect(200);
    let run = AgentRun.parse(
      (await alice.post(`/v1/tasks/${providerTask}/runs`, { agentId: agent }, h).expect(202)).body,
    );
    for (let i = 0; i < 100 && run.state !== 'succeeded' && run.state !== 'failed'; i++) {
      await new Promise((r) => setTimeout(r, 200));
      run = AgentRun.parse((await alice.get(`/v1/agent-runs/${run.id}`, h).expect(200)).body);
    }
    expect(run.state).toBe('succeeded');
    expect(await taskState(providerTask)).toBe('in_review');
    expect(await approvals(alice)).toContainEqual(
      expect.objectContaining({ kind: 'task_review', id: providerTask }),
    );

    const reportPath = `/v1/tenants/${tenant}/operations`;
    const [oldReport, newReport] = await Promise.all(
      [alice, rustAlice].map((user) => user.get(reportPath).expect(200)),
    );
    expect({ ...newReport.body, generatedAt: null }).toEqual({
      ...oldReport.body,
      generatedAt: null,
    });
    const ops = OperationsSummary.parse(newReport.body);
    expect(ops.runsByState).toMatchObject({ succeeded: 1 });
    expect(ops.usageByProject).toEqual([
      {
        projectId: p.commerceProject,
        projectName: 'Commerce',
        runs: 1,
        steps: 1,
        toolCalls: 0,
        promptTokens: 300,
        completionTokens: 45,
        // The scripted test route declares no price.
        costMicros: 0,
      },
    ]);
  }, 60_000);

  it('4. delivery needs a published version and evidence; only then is the consumer released', async () => {
    // Analytics still pins 1.0.0, which 2.1.0 breaks: publication needs an independently
    // approved proposal even though 2.1.0 is compatible with 2.0.0 (ADR-0070).
    const publish21 = (changeProposalId?: string) =>
      alice.post(
        `/v1/interfaces/${p.ordersInterface}/versions`,
        {
          semanticVersion: '2.1.0',
          environments: ['staging'],
          requiredScopes: [],
          contract: v21(),
          ...(changeProposalId ? { changeProposalId } : {}),
        },
        h,
      );
    expect((await publish21().expect(409)).body.detail).toContain(
      '1.0.0, which consumers still pin',
    );
    const delivery = ChangeProposal.parse(
      (
        await carol
          .post(
            `/v1/interfaces/${p.ordersInterface}/change-proposals`,
            { semanticVersion: '2.1.0', contract: v21() },
            h,
          )
          .expect(201)
      ).body,
    );
    expect(delivery).toMatchObject({
      compatibility: 'compatible',
      worstAcrossVersions: 'breaking',
    });
    await alice
      .post(
        `/v1/change-proposals/${delivery.id}/decision`,
        { decision: 'approved', reason: 'Analytics is migrating with the delivered capability' },
        ifm(delivery.version),
      )
      .expect(200);
    const published = (await publish21(delivery.id).expect(201)).body.id as string;
    for (const action of ['start', 'submit_review'])
      cr = CapabilityRequest.parse(
        (
          await alice
            .post(
              `/v1/capability-requests/${cr.id}/actions`,
              { action, reason: action },
              ifm(cr.version),
            )
            .expect(200)
        ).body,
      );
    expect(await taskState(migrationTask)).toBe('blocked');
    const evidence = (
      await db.su.query(`SELECT id FROM evidence_records WHERE subject_id = $1`, [published])
    ).rows[0].id as string;
    cr = CapabilityRequest.parse(
      (
        await alice
          .post(
            `/v1/capability-requests/${cr.id}/delivery`,
            {
              interfaceVersionId: published,
              providerEvidenceIds: [evidence],
              reason: '2.1.0 adds refundedCents',
            },
            ifm(cr.version),
          )
          .expect(200)
      ).body,
    );
    expect(await taskState(migrationTask)).toBe('ready');
    expect(await taskState(cr.providerTaskId ?? '')).toBe('accepted');
  });

  it('5. only the consumer’s passing verification closes the request; the record is complete', async () => {
    await alice
      .post(
        `/v1/capability-requests/${cr.id}/verification`,
        { result: 'passed', reason: 'self', evidence: { origin: 'manual' } },
        ifm(cr.version),
      )
      .expect(403);
    cr = CapabilityRequest.parse(
      (
        await dave
          .post(
            `/v1/capability-requests/${cr.id}/verification`,
            {
              result: 'passed',
              reason: 'Contract tests pass against 2.1.0',
              evidence: {
                origin: 'ci:analytics-contract-tests',
                summary: { passed: 6, failed: 0 },
              },
            },
            ifm(cr.version),
          )
          .expect(200)
      ).body,
    );
    expect(cr.state).toBe('verified_closed');
    expect((await approvals(alice)).filter((a) => a.kind !== 'task_review')).toEqual([]);

    const audit = AuditEventPage.parse(
      (await rustAlice.get(`/v1/tenants/${tenant}/audit-events?limit=100`).expect(200)).body,
    );
    const actions = audit.items.map((e) => e.action);
    for (const a of [
      'change_proposal.created',
      'change_proposal.approved',
      'interface_version.published',
      'capability_request.submitted',
      'capability_request.accepted',
      'capability_request.published',
      'capability_request.verified_closed',
    ])
      expect(actions).toContain(a);
    expect(audit.items.every((e) => !JSON.stringify(e).includes('Bearer'))).toBe(true);
  });

  it('6. reconciliation reports provider failures instead of hiding them', async () => {
    // Arrange: a connection that was verified once but whose credential is no longer on the server.
    const conn = (
      await db.su.query(
        `INSERT INTO connections (tenant_id, company_id, provider, display_name, credential_ref, status, account_login, last_verified_at, created_by) SELECT tenant_id, id, 'github', 'Credential since removed', 'env:AICOS_TEST_MISSING_TOKEN', 'active', 'acme-bot', now(), $2 FROM companies WHERE id = $1 RETURNING id`,
        [p.company, cr.requestedBy],
      )
    ).rows[0].id as string;
    await db.su.query(`UPDATE repositories SET connection_id = $1 WHERE company_id = $2`, [
      conn,
      p.company,
    ]);
    await client(native.publicUrl, 'dave@alpha.test')
      .post(`/v1/companies/${p.company}/reconciliation`, undefined, h)
      .expect(403);
    const r = ReconciliationResult.parse(
      (await rustAlice.post(`/v1/companies/${p.company}/reconciliation`, undefined, h).expect(200))
        .body,
    );
    expect(r.repositories.checked).toBe(1);
    expect(r.repositories.verified).toBe(0);
    expect(r.repositories.failed).toHaveLength(1);
    expect(r.repositories.failed[0]?.error).not.toMatch(/ghp_|token=/i);
  });

  it('7. operations data stays inside the tenant and the audit trail is restricted', async () => {
    await bob.get(`/v1/tenants/${tenant}/approvals`).expect(404);
    await bob.get(`/v1/tenants/${tenant}/operations`).expect(404);
    await client(native.publicUrl, 'bob@beta.test')
      .get(`/v1/tenants/${tenant}/audit-events`)
      .expect(404);
    await client(native.publicUrl, 'dave@alpha.test')
      .get(`/v1/tenants/${tenant}/audit-events`)
      .expect(403);
    const path = `/v1/tenants/${tenant}/audit-events?limit=2`;
    const [reference, result] = await Promise.all(
      [alice, rustAlice].map((user) => user.get(path).expect(200)),
    );
    expect(result.text).toBe(reference.text);
    expect(result.headers.etag).toBe(reference.headers.etag);
    const page = AuditEventPage.parse(result.body);
    expect(page.nextCursor).not.toBeNull();
    const next = AuditEventPage.parse(
      (
        await alice
          .get(
            `/v1/tenants/${tenant}/audit-events?limit=2&cursor=${encodeURIComponent(page.nextCursor ?? '')}`,
          )
          .expect(200)
      ).body,
    );
    expect(next.items[0]?.createdAt <= (page.items[1]?.createdAt ?? '')).toBe(true);
    expect(next.items.some((e) => page.items.some((x) => x.id === e.id))).toBe(false);
  });
});
