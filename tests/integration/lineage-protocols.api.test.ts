import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessGrant,
  AssetGraph,
  ChangeProposal,
  ChangeSimulation,
  Interface,
  InterfaceDetail,
  InvitationCreated,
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
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * LIF-011 (ADR-0044): AsyncAPI and JSON Schema event contracts, event schema evolution rules,
 * environment-specific dependency graphs and read-only change simulation.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
let alice: ApiClient; // owner (decides grants and proposals)
let carol: ApiClient; // auditor (read-only)
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let h: Record<string, string>;
let bobH: Record<string, string>;
let billingApp: string;
let events: string; // AsyncAPI interface
let eventsV1: string;
let orderCreated: string; // JSON Schema event interface
let grant: ReturnType<typeof AccessGrant.parse>;

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const SEND = 'SEND orders.created';

const orderEvents = () => ({
  asyncapi: '3.0.0',
  info: { title: 'Order events', version: '1.0.0' },
  channels: {
    orderCreated: {
      address: 'orders.created',
      messages: { OrderCreated: { $ref: '#/components/messages/OrderCreated' } },
    },
    paymentRequested: {
      address: 'payments.requested',
      messages: {
        PaymentRequested: {
          payload: {
            type: 'object',
            required: ['orderId'],
            properties: { orderId: { type: 'string' } },
          },
        },
      },
    },
  },
  operations: {
    publishOrderCreated: { action: 'send', channel: { $ref: '#/channels/orderCreated' } },
    receivePayment: { action: 'receive', channel: { $ref: '#/channels/paymentRequested' } },
  },
  components: {
    messages: {
      OrderCreated: { name: 'OrderCreated', payload: { $ref: '#/components/schemas/Order' } },
    },
    schemas: {
      Order: {
        type: 'object',
        required: ['id', 'totalCents'],
        properties: { id: { type: 'string' }, totalCents: { type: 'integer' } },
      },
    },
  },
});
type Doc = ReturnType<typeof orderEvents>;
const withDoc = (fn: (d: Doc) => void) => {
  const d = orderEvents();
  fn(d);
  return d;
};
/** Consumers read `totalCents`; removing it is breaking for them. */
const breaking = () =>
  withDoc((d) => {
    delete (
      d.components.schemas.Order.properties as Partial<
        Doc['components']['schemas']['Order']['properties']
      >
    ).totalCents;
    d.components.schemas.Order.required = ['id'];
  });

const orderCreatedSchema = () => ({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'orders.order-created',
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string' }, status: { type: 'string', enum: ['open', 'paid'] } },
});

/** Row counts of everything a proposal (or any mutation) would write. */
async function counts() {
  const r = await db.su.query<Record<string, number>>(
    `SELECT (SELECT count(*)::int FROM change_proposals) AS change_proposals,
            (SELECT count(*)::int FROM tasks) AS tasks,
            (SELECT count(*)::int FROM audit_events) AS audit_events,
            (SELECT count(*)::int FROM outbox_events) AS outbox_events,
            (SELECT count(*)::int FROM knowledge_items) AS knowledge_items,
            (SELECT count(*)::int FROM artifacts) AS artifacts,
            (SELECT count(*)::int FROM evidence_records) AS evidence_records,
            (SELECT count(*)::int FROM interface_versions) AS interface_versions`,
  );
  return r.rows[0]!;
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
  const tenant = await createTenant(alice, 'protocols-tenant');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant, 'proto');
  h = { 'X-Tenant-Id': tenant };
  bobH = { 'X-Tenant-Id': await createTenant(bob, 'protocols-other') };
  const products = (await alice.get(`/v1/companies/${p.company}/products`, h).expect(200)).body
    .items as { id: string }[];
  billingApp = (
    await alice
      .post(
        `/v1/companies/${p.company}/applications`,
        {
          slug: 'billing',
          name: 'Billing',
          productId: products[0]!.id,
          owningProjectId: p.analyticsProject,
        },
        h,
      )
      .expect(201)
  ).body.id;
});
afterAll(async () => {
  await stopNative(native?.child);
  await api.close();
  await db.drop();
});

describe('AsyncAPI and JSON Schema event interfaces (LIF-011)', () => {
  it('creates interfaces with an immutable protocol; existing ones stay OpenAPI', async () => {
    const legacy = InterfaceDetail.parse(
      (await dave.get(`/v1/interfaces/${p.ordersInterface}`, h).expect(200)).body,
    );
    expect(legacy.protocol).toBe('openapi');
    events = Interface.parse(
      (
        await dave
          .post(
            `/v1/applications/${p.commerceApp}/interfaces`,
            { slug: 'order-events', name: 'Order events', protocol: 'asyncapi' },
            h,
          )
          .expect(201)
      ).body,
    ).id;
    orderCreated = Interface.parse(
      (
        await dave
          .post(
            `/v1/applications/${p.commerceApp}/interfaces`,
            { slug: 'order-created', name: 'Order created', protocol: 'json_schema_event' },
            h,
          )
          .expect(201)
      ).body,
    ).id;
    await dave
      .post(
        `/v1/applications/${p.commerceApp}/interfaces`,
        { slug: 'grpc-api', name: 'gRPC', protocol: 'grpc' },
        h,
      )
      .expect(400);
    // No route changes a protocol: the source update refuses the field outright.
    await alice.patch(`/v1/interfaces/${events}`, { protocol: 'openapi' }, h).expect(400);
    // An auditor reads but registers nothing.
    await carol
      .post(
        `/v1/applications/${p.commerceApp}/interfaces`,
        { slug: 'audit-events', name: 'A', protocol: 'asyncapi' },
        h,
      )
      .expect(403);
  });

  it('publishes AsyncAPI versions with SEND/RECEIVE operations and refuses other documents', async () => {
    const publish = (contract: unknown, version = '1.0.0') =>
      dave
        .at(native.publicUrl)
        .post(
          `/v1/interfaces/${events}/versions`,
          { semanticVersion: version, environments: ['staging', 'production'], contract },
          h,
        );
    const openapi = (
      await publish({ openapi: '3.1.0', info: { title: 'x', version: '1' } }).expect(400)
    ).body;
    expect(openapi.detail).toMatch(/AsyncAPI document/);
    expect(openapi.errors[0].message).toMatch(/unsupported AsyncAPI version/);
    const ssrf = withDoc((d) => {
      (d.components.schemas as Record<string, unknown>).Order = {
        $ref: 'http://169.254.169.254/latest/meta-data',
      };
    });
    expect((await publish(ssrf).expect(400)).body.errors[0].message).toMatch(/external \$ref/);
    const v = (await publish(orderEvents()).expect(201)).body;
    eventsV1 = v.id;
    expect(
      v.operations.map((o: { method: string; path: string }) => `${o.method} ${o.path}`),
    ).toEqual(['RECEIVE payments.requested', SEND]);
    const evidence = await db.su.query<{ summary: unknown }>(
      `SELECT summary FROM evidence_records WHERE subject_id = $1`,
      [eventsV1],
    );
    expect(evidence.rows[0]!.summary).toMatchObject({
      protocol: 'asyncapi',
      specVersion: '3.0.0',
      operationCount: 2,
    });
  });

  it('publishes a JSON Schema event as the single EVENT operation', async () => {
    await dave
      .at(native.publicUrl)
      .post(
        `/v1/interfaces/${orderCreated}/versions`,
        {
          semanticVersion: '1.0.0',
          environments: ['staging'],
          contract: { ...orderCreatedSchema(), $schema: 'http://json-schema.org/draft-07/schema#' },
        },
        h,
      )
      .expect(400);
    const v = (
      await dave
        .at(native.publicUrl)
        .post(
          `/v1/interfaces/${orderCreated}/versions`,
          { semanticVersion: '1.0.0', environments: ['staging'], contract: orderCreatedSchema() },
          h,
        )
        .expect(201)
    ).body;
    expect(v.operations).toEqual([
      { method: 'EVENT', path: 'orders.order-created', operationId: null, summary: null },
    ]);
    // Evolution under aicos-event-diff@1: an enum widening is potentially breaking (no gate).
    const widened = orderCreatedSchema();
    widened.properties.status.enum = ['open', 'paid', 'refunded'];
    const sim = ChangeSimulation.parse(
      (
        await dave
          .post(`/v1/interfaces/${orderCreated}/change-simulations`, { contract: widened }, h)
          .expect(200)
      ).body,
    );
    expect(sim).toMatchObject({
      protocol: 'json_schema_event',
      compatibility: 'potentially_breaking',
      rulesVersion: 'aicos-event-diff@1',
      requiresApprovedProposal: false,
    });
  });

  it('grants and dependencies use the protocol’s operations', async () => {
    const ask = (interfaceId: string, operations: string[], who = dave) =>
      migrated.get(who)!.post(
        '/v1/access-grants',
        {
          consumerApplicationId: p.analyticsApp,
          interfaceId,
          environment: 'staging',
          operations,
          justification: 'Order analytics',
        },
        h,
      );
    await ask(events, ['GET /orders']).expect(400); // not an AsyncAPI operation
    await ask(events, ['SEND payments.requested']).expect(400); // not published
    await ask(events, ['PUBLISH orders.created']).expect(400); // 2.x verbs are normalized
    await ask(orderCreated, ['EVENT orders.order-created']).expect(201);
    grant = AccessGrant.parse((await ask(events, [SEND]).expect(201)).body);
    grant = AccessGrant.parse(
      (
        await migrated
          .get(alice)!
          .post(
            `/v1/access-grants/${grant.id}/decision`,
            { decision: 'approved', reason: 'Analytics reads order events', expiresInDays: 30 },
            ifm(grant.version),
          )
          .expect(200)
      ).body,
    );
    expect(grant.operations).toEqual([SEND]);
    for (const [consumer, environment] of [
      [p.analyticsApp, 'staging'],
      [billingApp, 'production'],
    ] as const)
      await dave
        .post(
          `/v1/applications/${consumer}/dependencies`,
          { interfaceVersionId: eventsV1, environment },
          h,
        )
        .expect(201);
  });
});

describe('environment-specific dependency graphs (LIF-011)', () => {
  const graph = async (q: string) =>
    AssetGraph.parse(
      await compareApiRead(
        migrated.get(dave)!,
        dave,
        `/v1/assets/interface/${events}/graph?direction=up&depth=1${q}`,
        h,
      ),
    );
  const names = (g: ReturnType<typeof AssetGraph.parse>) => g.nodes.map((n) => n.name).sort();

  it('filters consumes relations by the dependency environment and omits unreachable nodes', async () => {
    const all = await graph('');
    expect(all.environment).toBeNull();
    expect(names(all)).toEqual(['Analytics Service', 'Billing', 'Commerce API', 'Order events']);
    const staging = await graph('&environment=staging');
    expect(staging.environment).toBe('staging');
    expect(names(staging)).toEqual(['Analytics Service', 'Commerce API', 'Order events']);
    expect(staging.edges.map((e) => e.relation).sort()).toEqual(['consumes', 'produces']);
    const production = await graph('&environment=production');
    expect(names(production)).toEqual(['Billing', 'Commerce API', 'Order events']);
    expect(names(await graph('&environment=development'))).toEqual([
      'Commerce API',
      'Order events',
    ]);
    await dave.get(`/v1/assets/interface/${events}/graph?environment=prod`, h).expect(400);
  });
});

describe('change simulation (LIF-011)', () => {
  it('returns the full impact report and writes nothing', async () => {
    // An open capability request to the provider application is affected work.
    const cap = (
      await dave
        .post(
          `/v1/companies/${p.company}/capability-requests`,
          {
            requesterProjectId: p.analyticsProject,
            consumerApplicationId: p.analyticsApp,
            providerApplicationId: p.commerceApp,
            title: 'Refund events',
            requestedOutcome: 'Publish refunds on the order events channel',
            acceptanceCriteria: ['A refund message exists'],
            gapEvidence: 'No refund message in 1.0.0',
            targetEnvironment: 'staging',
            dataClassification: 'internal',
          },
          { ...h, 'Idempotency-Key': `cap-${Date.now()}` },
        )
        .expect(201)
    ).body.id as string;
    const before = await counts();
    const sim = ChangeSimulation.parse(
      (
        await carol // an auditor can simulate: nothing is recorded
          .post(
            `/v1/interfaces/${events}/change-simulations`,
            { contract: breaking(), semanticVersion: '2.0.0' },
            h,
          )
          .expect(200)
      ).body,
    );
    expect(await counts()).toEqual(before);
    expect(sim).toMatchObject({
      interfaceId: events,
      protocol: 'asyncapi',
      baselineVersionId: eventsV1,
      candidateSemanticVersion: '2.0.0',
      compatibility: 'breaking',
      rulesVersion: 'aicos-event-diff@1',
      requiresApprovedProposal: true,
    });
    expect(sim.findings).toContainEqual(
      expect.objectContaining({
        rule: 'event-field-removed',
        location: `${SEND} OrderCreated.totalCents`,
      }),
    );
    expect(
      sim.knownConsumers.map((c) => [c.consumerName, c.environment, c.migrationTaskId]),
    ).toEqual([
      ['Billing', 'production', null],
      ['Analytics Service', 'staging', null],
    ]);
    expect(
      sim.consumersByEnvironment.map((e) => [e.environment, e.consumerApplicationIds]),
    ).toEqual([
      ['staging', [p.analyticsApp]],
      ['production', [billingApp]],
    ]);
    expect(sim.affectedGrants).toEqual([
      expect.objectContaining({
        grantId: grant.id,
        status: 'approved',
        affectedOperations: [SEND],
      }),
    ]);
    expect(sim.affectedCapabilityRequests).toEqual([
      expect.objectContaining({ requestId: cap, reason: 'open_request', state: 'submitted' }),
    ]);
    expect(sim.coverageNote).toMatch(/Only registered consumers are known/);

    // A change outside the granted operation does not touch the grant.
    const receiveOnly = withDoc((d) => {
      d.channels.paymentRequested.messages.PaymentRequested.payload.required.push('amount');
      (
        d.channels.paymentRequested.messages.PaymentRequested.payload.properties as Record<
          string,
          unknown
        >
      ).amount = { type: 'integer' };
    });
    const other = ChangeSimulation.parse(
      (
        await dave
          .post(`/v1/interfaces/${events}/change-simulations`, { contract: receiveOnly }, h)
          .expect(200)
      ).body,
    );
    expect(other.compatibility).toBe('breaking');
    expect(other.affectedGrants).toEqual([]);
    expect(await counts()).toEqual(before);
  });

  it('refuses invalid candidates, unknown interfaces, other tenants and non-members', async () => {
    const url = `/v1/interfaces/${events}/change-simulations`;
    await dave.post(url, { contract: { openapi: '3.1.0' } }, h).expect(400);
    await dave.post(url, { contract: orderEvents(), extra: true }, h).expect(400);
    await dave
      .post(
        `/v1/interfaces/00000000-0000-4000-8000-000000000000/change-simulations`,
        {
          contract: orderEvents(),
        },
        h,
      )
      .expect(404);
    await bob.post(url, { contract: orderEvents() }, bobH).expect(404); // other tenant
    await bob.post(url, { contract: orderEvents() }, h).expect(404); // no membership
    const fresh = Interface.parse(
      (
        await dave
          .post(
            `/v1/applications/${p.commerceApp}/interfaces`,
            { slug: 'unpublished-events', name: 'U', protocol: 'asyncapi' },
            h,
          )
          .expect(201)
      ).body,
    ).id;
    await dave
      .post(`/v1/interfaces/${fresh}/change-simulations`, { contract: orderEvents() }, h)
      .expect(409);
  });
});

describe('hostile candidates (review fix round 1)', () => {
  it('malformed refs, deep nesting and self-references are 400 or bounded, never 500 or slow', async () => {
    const url = `/v1/interfaces/${orderCreated}/change-simulations`;
    const bad = { ...orderCreatedSchema(), properties: { id: { $ref: '#/%ZZ' } } };
    expect((await dave.post(url, { contract: bad }, h).expect(400)).body.errors[0].message).toMatch(
      /does not resolve/,
    );
    let deep: Record<string, unknown> = {};
    for (let i = 0; i < 1000; i++) deep = { properties: { a: deep } };
    expect(
      (await dave.post(url, { contract: { ...orderCreatedSchema(), ...deep } }, h).expect(400)).body
        .errors[0].message,
    ).toMatch(/nested deeper than 64 levels/);
    const props: Record<string, unknown> = { id: { type: 'string' } };
    for (let i = 0; i < 30; i++) props[`p${i}`] = { $ref: '#' };
    const t = Date.now();
    const sim = ChangeSimulation.parse(
      (
        await dave
          .post(url, { contract: { ...orderCreatedSchema(), properties: props } }, h)
          .expect(200)
      ).body,
    );
    expect(Date.now() - t).toBeLessThan(2000);
    expect(sim.compatibility).toBe('breaking'); // `status` was removed
  });
});

describe('event schema evolution gates publication (LIF-006 for events)', () => {
  it('a breaking event change needs an approved proposal; consumers are listed per environment', async () => {
    const publish = (contract: unknown, version: string, extra: Record<string, unknown> = {}) =>
      dave
        .at(native.publicUrl)
        .post(
          `/v1/interfaces/${events}/versions`,
          { semanticVersion: version, environments: ['staging', 'production'], contract, ...extra },
          h,
        );
    expect((await publish(breaking(), '2.0.0').expect(409)).body.detail).toMatch(/breaking/);
    const proposal = ChangeProposal.parse(
      (
        await dave
          .at(native.publicUrl)
          .post(
            `/v1/interfaces/${events}/change-proposals`,
            { semanticVersion: '2.0.0', contract: breaking() },
            { ...h, 'Idempotency-Key': `prop-${Date.now()}` },
          )
          .expect(201)
      ).body,
    );
    expect(proposal.rulesVersion).toBe('aicos-event-diff@1');
    expect(proposal.consumersByEnvironment.map((e) => e.environment)).toEqual([
      'staging',
      'production',
    ]);
    expect(proposal.knownConsumers.every((c) => c.migrationTaskId)).toBe(true);
    await dave
      .post(
        `/v1/change-proposals/${proposal.id}/decision`,
        { decision: 'approved', reason: 'mine' },
        ifm(proposal.version),
      )
      .expect(403);
    await alice
      .post(
        `/v1/change-proposals/${proposal.id}/decision`,
        { decision: 'approved', reason: 'Consumers migrate' },
        ifm(proposal.version),
      )
      .expect(200);
    await publish(breaking(), '2.0.0', { changeProposalId: proposal.id }).expect(201);
    // A new required field the producer must send is compatible for consumers: no gate.
    const additive = breaking();
    (additive.components.schemas.Order.properties as Record<string, unknown>).currency = {
      type: 'string',
    };
    additive.components.schemas.Order.required = ['id', 'currency'];
    // While consumers still pin 1.0.0 it breaks them, so it is gated (ADR-0070)…
    expect((await publish(additive, '2.1.0').expect(409)).body.detail).toContain(
      '1.0.0, which consumers still pin',
    );
    // …and once they have moved off 1.0.0 it publishes without a proposal.
    await db.su.query(
      `UPDATE dependency_edges e SET retired_at = now() FROM interface_versions v
        WHERE v.id = e.interface_version_id AND v.interface_id = $1 AND v.semantic_version = '1.0.0'`,
      [events],
    );
    await publish(additive, '2.1.0').expect(201);
  });
});
