import {
  compareApiRead,
  startNative,
  stopNative,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  InvitationCreated,
  ModelEndpoint,
  Objective,
  PlanDraft,
  Project,
  ProjectSpendLimit,
  SpendReconciliation,
  SpendReconciliationPreview,
} from '@aicos/contracts';
import { modelRegistry } from '../../apps/worker/src/models.js';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';

/**
 * Stored completion receipts per model endpoint (ADR-0088). Real Keycloak users, PostgreSQL
 * with RLS, Temporal, the real worker on the run-bound role and the real OpenAI-compatible
 * adapter against a local provider stand-in that records every request body it receives.
 *
 * Stand-in behaviours (by endpoint alias): `keeps*` retains an answer only when the request
 * asked for it (`store: true`) and serves it back at GET /chat/completions/<id>; `drops`
 * accepts the flag and retains nothing; `rejects` refuses a request carrying `store` (400);
 * `plain` and `free` answer with usage; `hang*` never answers in time. The `keeps`, `drops`
 * and `edited` answers carry no usage, so a priced call cannot settle from them and stays
 * ambiguous with its response id.
 *
 * Tariff of the paid endpoints: 0 per 1k prompt tokens, 1000 per 1k completion tokens: one call
 * reserves 4096 micros; a retained record of 10 completion tokens costs 10.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let worker: TestWorker;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
let daveId: string;
let standIn: Server;
const posts: Record<string, string[]> = {};
const lookups: Record<string, number> = {};
const retained = new Map<string, { model: string; prompt: number; completion: number }>();
const endpoints: Record<string, ReturnType<typeof ModelEndpoint.parse>> = {};
const taskQueue = `test-receipts-${randomUUID()}`;
const registry = modelRegistry('http://127.0.0.1:9');
const RESERVATION = 4096;
const ALIASES = {
  keeps: true,
  edited: true,
  drops: true,
  rejects: true,
  hangstore: true,
  plain: false,
  hang: false,
  free: false,
} as const;
type Alias = keyof typeof ALIASES;
const route = (a: Alias) => `openai-compatible:${a}:m`;
const ifm = (v: number, base = h) => ({ ...base, 'If-Match': `"${v}"` });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sent = (a: Alias) => posts[a] ?? [];
const lastBody = (a: Alias) => JSON.parse(sent(a).at(-1)!) as Record<string, unknown>;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

async function project(slug: string): Promise<string> {
  return Project.parse(
    (await alice.post(`/v1/companies/${p.company}/projects`, { slug, name: slug }, h).expect(201))
      .body,
  ).id;
}
async function readyTask(projectId: string): Promise<string> {
  const t = await alice
    .post(
      `/v1/projects/${projectId}/tasks`,
      { title: `Task ${randomUUID().slice(0, 8)}`, description: 'Answer briefly.' },
      h,
    )
    .expect(201);
  await alice
    .post(`/v1/tasks/${t.body.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(1))
    .expect(200);
  return t.body.id;
}
async function agent(modelRoutes: string[]) {
  const slug = `a-${randomUUID().slice(0, 8)}`;
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Analyst',
          instructions: 'Answer in one short sentence.',
          allowedTools: ['task_details'],
          modelRoutes,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}
async function runOn(projectId: string, aliases: Alias[]) {
  const run = AgentRun.parse(
    (
      await alice
        .post(
          `/v1/tasks/${await readyTask(projectId)}/runs`,
          { agentId: await agent(aliases.map(route)) },
          h,
        )
        .expect(202)
    ).body,
  );
  return AgentRun.parse(
    await waitForRun(
      alice,
      h['X-Tenant-Id']!,
      run.id,
      (r) => r.state !== 'queued' && r.state !== 'running',
      60_000,
    ),
  );
}
const holds = async (projectId: string) =>
  ProjectSpendLimit.parse(
    (await alice.get(`/v1/projects/${projectId}/spend-limit`, h).expect(200)).body,
  ).holds;
const reservations = async (projectId: string) =>
  (
    await db.su.query<{
      id: string;
      route: string;
      state: string;
      request_digest: string | null;
      provider_response_id: string | null;
      endpoint_version: number | null;
      settled_micros: string | null;
    }>(
      `SELECT id, route, state, request_digest, provider_response_id, endpoint_version,
              settled_micros::text
         FROM model_spend_reservations WHERE project_id = $1 ORDER BY created_at, attempt_key`,
      [projectId],
    )
  ).rows;
const holdPath = (projectId: string, reservationId: string) =>
  `/v1/projects/${projectId}/spend-limit/holds/${reservationId}/reconciliation`;
const preview = async (projectId: string, reservationId: string) =>
  SpendReconciliationPreview.parse(
    await compareApiRead(alice.at(native.publicUrl), alice, holdPath(projectId, reservationId), h),
  );

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl, { ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'true' });
  api = await startRustApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, registry, { modelTimeoutMs: 2_500 });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'receipts-tenant');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  daveId = (await dave.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'receipts-other');
  bh = { 'X-Tenant-Id': bobTenant };

  standIn = createServer((req, res) => {
    const [, alias = '', , , , id] = (req.url ?? '').split('/');
    const send = (status: number, body: unknown) => {
      if (res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET') {
      lookups[alias] = (lookups[alias] ?? 0) + 1;
      const rec = id ? retained.get(decodeURIComponent(id)) : undefined;
      if (!rec) return send(404, { error: { message: 'not found' } });
      return send(200, {
        object: 'chat.completion',
        id: decodeURIComponent(id!),
        model: rec.model,
        created: 1_789_000_000,
        usage: {
          prompt_tokens: rec.prompt,
          completion_tokens: rec.completion,
          total_tokens: rec.prompt + rec.completion,
        },
        choices: [{ index: 0, message: { role: 'assistant', content: 'Done.' } }],
      });
    }
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => (raw += c));
    req.on('end', () => {
      (posts[alias] ??= []).push(raw);
      const body = JSON.parse(raw) as { store?: unknown };
      const rid = `chatcmpl-${randomUUID()}`;
      if (alias.startsWith('hang')) return setTimeout(() => send(200, {}), 30_000);
      if (alias === 'rejects' && 'store' in body)
        return send(400, { error: { message: 'Unrecognized request argument supplied: store' } });
      if (alias.startsWith('keeps') || alias === 'edited' || alias === 'drops') {
        // Retained only on request, and never by `drops`.
        if (body.store === true && alias !== 'drops')
          retained.set(rid, { model: 'm-2024-08-06', prompt: 30, completion: 10 });
        return send(200, { id: rid, choices: [{ message: { content: 'Done.' } }] });
      }
      send(200, {
        id: rid,
        choices: [{ message: { content: 'Done.' } }],
        usage: { prompt_tokens: 30, completion_tokens: 10 },
      });
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => standIn.once('listening', r));
  const port = (standIn.address() as AddressInfo).port;
  for (const [alias, store] of Object.entries(ALIASES) as [Alias, boolean][])
    endpoints[alias] = ModelEndpoint.parse(
      (
        await alice
          .post(
            `/v1/companies/${p.company}/model-endpoints`,
            {
              alias,
              baseUrl: `http://127.0.0.1:${port}/${alias}/v1`,
              pricePer1kPromptMicros: 0,
              pricePer1kCompletionMicros: alias === 'free' ? 0 : 1000,
              ...(store
                ? {
                    storeCompletions: true,
                    retentionAcknowledgement: {
                      acknowledged: true,
                      companyId: p.company,
                      baseUrl: `http://127.0.0.1:${port}/${alias}/v1`,
                      reviewedVersion: null,
                    },
                  }
                : {}),
            },
            h,
          )
          .expect(201)
      ).body,
    );
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: Object.keys(ALIASES).map((a) => route(a as Alias)),
        maxSteps: 5,
        maxToolCalls: 5,
        maxTotalTokens: 20_000,
        maxDurationSeconds: 120,
        maxCostMicros: 1_000_000,
        routing: 'ordered',
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await worker?.stop();
  await api?.close();
  standIn?.close();
  await db?.drop();
});

describe('the endpoint setting', () => {
  it('is off by default; owners and admins change it with If-Match; it is a new version', async () => {
    expect(endpoints.plain).toMatchObject({ storeCompletions: false, version: 1 });
    expect(endpoints.keeps).toMatchObject({ storeCompletions: true, version: 1 });
    const created = ModelEndpoint.parse(
      (
        await alice
          .post(
            `/v1/companies/${p.company}/model-endpoints`,
            {
              alias: 'settings',
              baseUrl: 'https://llm.example.com/v1',
              pricePer1kPromptMicros: 0,
              pricePer1kCompletionMicros: 0,
            },
            h,
          )
          .expect(201)
      ).body,
    );
    expect(created).toMatchObject({ storeCompletions: false, version: 1 });
    const path = `/v1/model-endpoints/${created.id}`;
    await dave.patch(path, { storeCompletions: true }, ifm(1)).expect(403);
    await dave
      .post(
        `/v1/companies/${p.company}/model-endpoints`,
        {
          alias: 'by-member',
          baseUrl: 'https://llm.example.com/v1',
          pricePer1kPromptMicros: 0,
          pricePer1kCompletionMicros: 0,
          storeCompletions: true,
        },
        h,
      )
      .expect(403);
    await bob.patch(path, { storeCompletions: true }, ifm(1, bh)).expect(404);
    await bob.get(path, bh).expect(404);
    await alice.patch(path, { storeCompletions: true }, h).expect(428);
    await alice.patch(path, { storeCompletions: true }, ifm(7)).expect(412);
    await alice.patch(path, { storeCompletions: 'yes' }, ifm(1)).expect(400);
    await alice.patch(path, { store: true }, ifm(1)).expect(400);
    const on = ModelEndpoint.parse(
      (
        await alice
          .patch(
            path,
            {
              storeCompletions: true,
              retentionAcknowledgement: {
                acknowledged: true,
                companyId: p.company,
                baseUrl: 'https://llm.example.com/v1',
                reviewedVersion: 1,
              },
            },
            ifm(1),
          )
          .expect(200)
      ).body,
    );
    expect(on).toMatchObject({ storeCompletions: true, version: 2 });
    const off = ModelEndpoint.parse(
      (await alice.patch(path, { storeCompletions: false }, ifm(2)).expect(200)).body,
    );
    expect(off).toMatchObject({ storeCompletions: false, version: 3 });
    const audit = await db.su.query<{ m: Record<string, unknown> }>(
      `SELECT event_metadata AS m FROM audit_events
        WHERE action = 'model_endpoint.updated' AND resource_id = $1 ORDER BY created_at`,
      [created.id],
    );
    expect(audit.rows.map((r) => r.m)).toMatchObject([
      { changed: ['store_completions'], storeCompletions: true, fromVersion: 1, toVersion: 2 },
      { changed: ['store_completions'], storeCompletions: false, fromVersion: 2, toVersion: 3 },
    ]);

    // The database refuses a member even without the API's role check.
    await expect(
      asRuntime(db.runtimeUrl, { userId: daveId, tenantId: h['X-Tenant-Id'] }, (c) =>
        c.query(`UPDATE model_endpoints SET store_completions = true WHERE id = $1`, [created.id]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asRuntime(db.runtimeUrl, { userId: daveId, tenantId: h['X-Tenant-Id'] }, (c) =>
        c.query(
          `INSERT INTO model_endpoints (tenant_id, company_id, alias, base_url, price_per_1k_prompt_micros,
             price_per_1k_completion_micros, store_completions, created_by)
           VALUES ($1, $2, 'member-store', 'https://llm.example.com/v1', 0, 0, true, $3)`,
          [h['X-Tenant-Id'], p.company, daveId],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    // A member's other endpoint edit (no change to the setting) is not affected by the guard.
    await asRuntime(db.runtimeUrl, { userId: daveId, tenantId: h['X-Tenant-Id'] }, (c) =>
      c.query(`UPDATE model_endpoints SET price_per_1k_prompt_micros = 0 WHERE id = $1`, [
        created.id,
      ]),
    );
  });
});

describe('the exact request body', () => {
  it('omits store by default and sends it only to the opted-in endpoint; the digest is of the bytes sent', async () => {
    const pr = await project('receipts-body');
    const before = { plain: sent('plain').length, keeps: sent('keeps').length };
    const plain = await runOn(pr, ['plain']);
    expect(plain.outcome).toBe('completed_unverified');
    expect(sent('plain').length - before.plain).toBe(1);
    expect(lastBody('plain')).not.toHaveProperty('store');
    expect(sent('keeps').length - before.keeps).toBe(0);
    const [plainRow] = await reservations(pr);
    expect(plainRow).toMatchObject({ route: route('plain'), state: 'settled' });
    expect(plainRow!.request_digest).toBe(sha256(sent('plain').at(-1)!));

    await runOn(pr, ['keeps']);
    expect(sent('keeps').length - before.keeps).toBe(1);
    expect(lastBody('keeps')).toMatchObject({ store: true, model: 'm', max_tokens: RESERVATION });
    const keepsRow = (await reservations(pr)).find((x) => x.route === route('keeps'))!;
    expect(keepsRow.request_digest).toBe(sha256(sent('keeps').at(-1)!));
    expect(keepsRow.endpoint_version).toBe(endpoints.keeps!.version);
  });

  it('a fallback carries the setting of the endpoint it goes to', async () => {
    const pr = await project('receipts-fallback');
    const before = { hang: sent('hang').length, keeps: sent('keeps').length };
    await runOn(pr, ['hang', 'keeps']);
    expect(sent('hang').length - before.hang).toBe(1);
    expect(sent('keeps').length - before.keeps).toBe(1);
    expect(lastBody('hang')).not.toHaveProperty('store');
    expect(lastBody('keeps')).toMatchObject({ store: true });
    expect((await reservations(pr)).map((x) => [x.route, x.state])).toEqual([
      [route('hang'), 'ambiguous'],
      [route('keeps'), 'ambiguous'],
    ]);
  });

  it('a planning run sends store only on an opted-in endpoint', async () => {
    const plan = async (alias: Alias) => {
      const pr = await project(`receipts-plan-${alias}`);
      const objective = Objective.parse(
        (
          await alice
            .post(`/v1/companies/${p.company}/objectives`, { title: `Plan ${alias}` }, h)
            .expect(201)
        ).body,
      );
      const proj = Project.parse((await alice.get(`/v1/projects/${pr}`, h).expect(200)).body);
      await alice
        .patch(`/v1/projects/${pr}`, { objectiveId: objective.id }, ifm(proj.version))
        .expect(200);
      const before = sent(alias).length;
      const d = PlanDraft.parse(
        (
          await alice
            .post(
              `/v1/objectives/${objective.id}/plan-drafts`,
              { projectId: pr, agentId: await agent([route(alias)]) },
              h,
            )
            .expect(201)
        ).body,
      );
      const end = Date.now() + 60_000;
      for (;;) {
        const cur = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${d.id}`, h)).body);
        if (cur.status !== 'draft' && cur.status !== 'generating') break;
        if (Date.now() > end) throw new Error('plan draft did not finish');
        await sleep(200);
      }
      expect(sent(alias).length - before).toBe(1);
      return lastBody(alias);
    };
    expect(await plan('plain')).not.toHaveProperty('store');
    expect(await plan('keeps')).toMatchObject({ store: true });
  });
});

describe('settling from a stored receipt', () => {
  it('an opted-in call is settled once from its retained record; no second call is made', async () => {
    const pr = await project('receipts-settle');
    const before = sent('keeps').length;
    const run = await runOn(pr, ['keeps']);
    // A priced answer without usage: never charged as zero, never retried as a second call.
    expect(run.outcome).toBe('failed');
    expect(run.failureReason).toMatch(/no token usage/);
    expect(sent('keeps').length - before).toBe(1);
    const [hold] = await holds(pr);
    expect(hold).toMatchObject({ state: 'ambiguous', reservedMicros: RESERVATION });
    const rid = hold!.providerResponseId!;
    expect(retained.has(rid)).toBe(true);
    const pv = await preview(pr, hold!.reservationId);
    expect(pv).toMatchObject({
      matched: true,
      endpoint: { alias: 'keeps', version: endpoints.keeps!.version },
      usage: { providerResponseId: rid, completionTokens: 10 },
      settlement: { settledMicros: 10 },
    });
    const done = SpendReconciliation.parse(
      (
        await alice
          .at(native.publicUrl)
          .post(holdPath(pr, hold!.reservationId), { providerResponseId: rid }, h)
          .expect(200)
      ).body,
    );
    expect(done).toMatchObject({ outcome: 'settled', settledMicros: 10, providerResponseId: rid });
    const again = SpendReconciliation.parse(
      (
        await alice
          .post(holdPath(pr, hold!.reservationId), { providerResponseId: rid }, h)
          .expect(200)
      ).body,
    );
    expect(again).toMatchObject({ outcome: 'already_reconciled' });
    expect((await reservations(pr)).map((x) => [x.state, x.settled_micros])).toEqual([
      ['settled', '10'],
    ]);
    expect(sent('keeps').length - before).toBe(1);
  });

  it('a provider that accepts the flag but retains nothing leaves the hold in full', async () => {
    const pr = await project('receipts-drops');
    const before = sent('drops').length;
    await runOn(pr, ['drops']);
    expect(sent('drops').length - before).toBe(1);
    expect(lastBody('drops')).toMatchObject({ store: true });
    const [hold] = await holds(pr);
    expect(hold?.providerResponseId).toMatch(/^chatcmpl-/);
    const pv = await preview(pr, hold!.reservationId);
    expect(pv.unmatched).toMatchObject({
      code: 'provider_record_not_found',
      message: expect.stringMatching(/store: true\), but the provider retained nothing/),
    });
    await alice
      .at(native.publicUrl)
      .post(holdPath(pr, hold!.reservationId), { providerResponseId: hold!.providerResponseId }, h)
      .expect(409);
    expect((await reservations(pr)).map((x) => x.state)).toEqual(['ambiguous']);
    expect(sent('drops').length - before).toBe(1);
  });

  it('a provider that rejects the parameter refuses the call: released, no fallback', async () => {
    const pr = await project('receipts-rejects');
    const before = { rejects: sent('rejects').length, plain: sent('plain').length };
    const run = await runOn(pr, ['rejects', 'plain']);
    expect(run.outcome).toBe('failed');
    expect(run.failureReason).toMatch(/returned 400; this endpoint sends store: true/);
    expect(sent('rejects').length - before.rejects).toBe(1);
    expect(sent('plain').length - before.plain).toBe(0);
    expect((await reservations(pr)).map((x) => [x.route, x.state])).toEqual([
      [route('rejects'), 'released'],
    ]);
  });

  it('an endpoint edit after the call means its record is no longer attributable', async () => {
    const pr = await project('receipts-edited');
    await runOn(pr, ['edited']);
    const [hold] = await holds(pr);
    expect(hold?.providerResponseId).toMatch(/^chatcmpl-/);
    const cur = ModelEndpoint.parse(
      (await alice.get(`/v1/model-endpoints/${endpoints.edited!.id}`, h).expect(200)).body,
    );
    await alice
      .patch(
        `/v1/model-endpoints/${cur.id}`,
        { pricePer1kCompletionMicros: 2000 },
        ifm(cur.version),
      )
      .expect(200);
    const looked = lookups.edited ?? 0;
    const pv = await preview(pr, hold!.reservationId);
    expect(pv.unmatched?.code).toBe('endpoint_changed');
    expect(lookups.edited ?? 0).toBe(looked);
    await alice
      .at(native.publicUrl)
      .post(holdPath(pr, hold!.reservationId), { providerResponseId: hold!.providerResponseId }, h)
      .expect(409);
    expect((await reservations(pr)).map((x) => x.state)).toEqual(['ambiguous']);
  });

  it('a timeout before any response id stays unresolved, even with receipts on', async () => {
    const pr = await project('receipts-timeout');
    const before = { hang: sent('hangstore').length, free: sent('free').length };
    await runOn(pr, ['hangstore', 'free']);
    expect(sent('hangstore').length - before.hang).toBe(1);
    expect(lastBody('hangstore')).toMatchObject({ store: true });
    // The fallback is the free route: no second paid call.
    expect(sent('free').length - before.free).toBe(1);
    const hold = (await holds(pr)).find((x) => x.route === route('hangstore'))!;
    expect(hold).toMatchObject({ state: 'ambiguous', providerResponseId: null });
    const pv = await preview(pr, hold.reservationId);
    expect(pv.unmatched?.code).toBe('no_provider_response');
    await alice
      .at(native.publicUrl)
      .post(holdPath(pr, hold.reservationId), { providerResponseId: 'chatcmpl-guess' }, h)
      .expect(409);
    expect((await reservations(pr)).find((x) => x.route === route('hangstore'))?.state).toBe(
      'ambiguous',
    );
  });
});
