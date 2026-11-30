import { createECDH, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  InvitationCreated,
  KnowledgeAcceptedWork,
  KnowledgeItem,
  MemberList,
  PushDeliveryAction,
  PushPayload,
  PushSubscription,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { ordersV1, seedPortfolio, type Portfolio } from '../support/catalog.js';
import { browser, startPushReceiver, type PushReceiver } from '../support/push-receiver.js';

/**
 * ADR-0186: "Accepted work reopened": an opt-in push to the reviewer named on acceptances a
 * knowledge correction reopened (ADR-0173/0176/0181), planned by the outbox relay from every
 * correction event (a person's new version or invalidation, a published interface version
 * superseding earlier facts) once per device and correction episode (the version, its lineage head
 * and the head's invalidation). Before every send and retry, and on click, the sender rechecks as
 * the subscriber: membership, decision permission, the whole lineage's visibility, the episode's
 * correction, an undecided acceptance of theirs, and the live opt-in. The lock screen names the
 * company only; the click opens the version's undecided rows. Real PostgreSQL with RLS, Keycloak
 * tokens, the relay and the sender; the push service is a scripted local server; only runs and
 * their receipts (as the worker commits them) and review states are arranged directly.
 */
function must<T>(v: T | null | undefined, what = 'value'): T {
  if (v === null || v === undefined) throw new Error(`missing ${what}`);
  return v;
}
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let relayDb: Kysely<DB>;
let push: PushReceiver;
let alice: ApiClient; // owner: creates tasks, corrects knowledge
let dave: ApiClient; // member: the reviewer named on the acceptances
let carol: ApiClient; // admin: a teammate who may resolve rows
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let agentId: string;
const ids: Record<string, string> = {};
const B = { d1: browser(), d2: browser(), c1: browser(), a1: browser() };
const KIND = 'knowledge_reopened';
/** Orders 1.1.0: 1.0.0 plus a liveness operation (a different contract). */
const ordersWithPing = () => {
  const c = ordersV1() as { paths: Record<string, unknown> };
  c.paths['/ping'] = {
    get: { operationId: 'ping', summary: 'Liveness', responses: { '204': { description: 'ok' } } },
  };
  return c;
};

type Item = ReturnType<typeof KnowledgeItem.parse>;
const create = async (body: Record<string, unknown>): Promise<Item> =>
  KnowledgeItem.parse(
    (await alice.post(`/v1/companies/${p.company}/knowledge`, body, h).expect(201)).body,
  );
const get = async (id: string): Promise<Item> =>
  KnowledgeItem.parse((await alice.get(`/v1/knowledge/${id}`, h).expect(200)).body);
const supersede = async (id: string, patch: Record<string, unknown>) => {
  const cur = await get(id);
  return KnowledgeItem.parse(
    (
      await alice
        .patch(`/v1/knowledge/${id}`, patch, { ...h, 'If-Match': `"${cur.version}"` })
        .expect(200)
    ).body,
  );
};
const invalidate = async (id: string, reason: string) => {
  const cur = await get(id);
  await alice
    .post(`/v1/knowledge/${id}/invalidate`, { reason }, { ...h, 'If-Match': `"${cur.version}"` })
    .expect(200);
};
async function task(title: string) {
  const t = await alice
    .post(`/v1/projects/${p.analyticsProject}/tasks`, { title, acceptanceCriteria: ['Done'] }, h)
    .expect(201);
  return t.body.id as string;
}
async function storedRun(taskId: string) {
  const { rows } = await db.su.query<{ id: string }>(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, created_at, started_at, ended_at)
     SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'test', 'scripted', 'x', $4,
            '{"maxSteps":3,"maxToolCalls":10,"maxTotalTokens":1000,"maxDurationSeconds":60}', '{knowledge_search}',
            $5, 'succeeded', 'completed_unverified', now() - interval '3 minutes', now() - interval '2 minutes', now()
       FROM tasks t WHERE t.id = $1
     RETURNING id`,
    [taskId, agentId, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, ids.alice],
  );
  const runId = must(rows[0]).id;
  await event(runId, 0, 'RUN_QUEUED', {});
  return runId;
}
const event = (runId: string, seq: number, type: string, payload: unknown) =>
  db.su.query(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,$4,$5,$6)`,
    [tenant, p.company, runId, seq, type, JSON.stringify(payload)],
  );
async function search(runId: string, versions: string[]) {
  await event(runId, 2, 'TOOL_SUCCEEDED', {
    tool: 'knowledge_search',
    resultPreview: '{}',
    knowledgeReceipts: { truncated: false },
  });
  for (const [i, v] of versions.entries())
    await db.su.query(
      `INSERT INTO knowledge_receipts (tenant_id, company_id, run_id, event_seq, position, knowledge_item_id, item_status, age_days, expired, received_at)
       VALUES ($1,$2,$3,2,$4,$5,'current',0,false,now() - interval '1 minute')`,
      [tenant, p.company, runId, i + 1, v],
    );
}
/** Dave accepts the task naming `reviewedRunId`; returns the acceptance's transition id. */
async function accept(taskId: string, reviewedRunId: string) {
  for (const state of ['ready', 'running', 'in_review'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, state]);
  const d = (await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body as {
    task: { version: number };
  };
  await dave
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to: 'accepted', reason: 'Totals match', reviewedRunId, noEvidenceCited: true },
      { ...h, 'If-Match': `"${d.task.version}"` },
    )
    .expect(200);
  const { rows } = await db.su.query<{ transition_id: string }>(
    `SELECT transition_id FROM task_acceptance_receipts WHERE task_id = $1`,
    [taskId],
  );
  return must(rows[0]).transition_id;
}
/** An acceptance by Dave whose reviewed run received `versionIds`. */
async function acceptedReceiving(title: string, versionIds: string[]) {
  const t = await task(title);
  const run = await storedRun(t);
  await search(run, versionIds);
  return accept(t, run);
}
const revisit = async (id: string, who: ApiClient = alice) =>
  KnowledgeAcceptedWork.parse(
    (await who.get(`/v1/knowledge/${id}/accepted-work`, h).expect(200)).body,
  );
async function resolve(id: string, transitionId: string, who: ApiClient = carol) {
  const r = await revisit(id, who);
  const c = must(r.correction, 'correction');
  await who
    .post(
      `/v1/knowledge/${id}/accepted-work/reviews`,
      {
        outcome: 'no_change',
        transitionId,
        reason: 'Checked: unaffected.',
        correction:
          c.kind === 'superseded'
            ? {
                kind: 'superseded',
                successorId: c.successor.id,
                currentId: c.current.id,
                currentInvalidated: c.current.status === 'invalidated',
              }
            : { kind: 'invalidated' },
      },
      h,
    )
    .expect(201);
}

const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sender = () => api.app.get(PushSender);
let round = 0;
async function subscribe(who: ApiClient, b: ReturnType<typeof browser>, name: string) {
  const r = await who
    .post(
      '/v1/me/push-subscriptions',
      { endpoint: `https://push.example.test/${name}`, keys: b.keys, kinds: [KIND, 'task_review'] },
      h,
    )
    .expect(201);
  const sub = PushSubscription.parse(r.body);
  await db.su.query(`SET session_replication_role = replica`);
  await db.su.query(`UPDATE push_subscriptions SET endpoint = $2 WHERE id = $1`, [
    sub.id,
    `${push.base}/${name}`,
  ]);
  await db.su.query(`SET session_replication_role = DEFAULT`);
  return sub.id;
}
type Row = {
  id: string;
  kind: string;
  status: string;
  reason: string | null;
  episode: string;
  record_id: string;
  record_type: string;
};
const rows = async (sub: string) =>
  (
    await db.su.query<Row>(
      `SELECT id, kind, status, reason, episode, record_id, record_type FROM push_deliveries
        WHERE subscription_id = $1 AND kind = $2 ORDER BY created_at, id`,
      [sub, KIND],
    )
  ).rows;
const all = async () =>
  (
    await db.su.query<Row>(
      `SELECT id, kind, status, reason, episode, record_id, record_type FROM push_deliveries
        WHERE tenant_id = $1 AND kind = $2 ORDER BY created_at, id`,
      [tenant, KIND],
    )
  ).rows;
const hits = (name: string) => push.seen.filter((s) => s.path === `/${name}`);
const action = async (who: ApiClient, sub: string, delivery: string) =>
  PushDeliveryAction.parse(
    await compareApiRead(
      who.at(native.publicUrl),
      who,
      `/v1/me/push-subscriptions/${sub}/deliveries/${delivery}/action`,
      h,
    ),
  );
const due = () =>
  db.su.query(
    `UPDATE push_deliveries SET not_before = now() - interval '1 second' WHERE tenant_id = $1 AND status = 'pending'`,
    [tenant],
  );
const episode = (v: string, head: string, invalidated = false) =>
  `knowledge_reopened:${v}:${head}:${invalidated ? 'invalidated' : 'current'}`;
const pathOf = (v: string) =>
  `/t/${tenant}/c/${p.company}/knowledge/${v}?review=undecided#revisit-h`;
const memberVersion = async (userId: string) =>
  MemberList.parse((await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body).items.find(
    (m) => m.userId === userId,
  )?.version;
let subs: Record<keyof typeof B, { id: string; name: string }>;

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
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'knowledge-reopened-push');
  for (const [who, role] of [
    [carol, 'admin'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  for (const [k, c] of [
    ['alice', alice],
    ['carol', carol],
    ['dave', dave],
  ] as const)
    ids[k] = (await c.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  agentId = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'researcher',
          name: 'Rae',
          roleTitle: 'Researcher',
          instructions: 'Check company knowledge first.',
          allowedTools: [],
          modelRoute: 'test:scripted',
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await relayDb?.destroy();
  await api?.close();
  await db?.drop();
  await push?.close();
});

beforeEach(async () => {
  await drain();
  await db.su.query(`DELETE FROM push_subscriptions WHERE tenant_id = $1`, [tenant]);
  round += 1;
  const mk = async (k: keyof typeof B, who: ApiClient) => {
    const name = `${k}-${round}`;
    return { id: await subscribe(who, B[k], name), name };
  };
  subs = {
    d1: await mk('d1', dave),
    d2: await mk('d2', dave),
    c1: await mk('c1', carol),
    a1: await mk('a1', alice),
  };
  push.seen.length = 0;
});

describe('Accepted work reopened (ADR-0186)', () => {
  it('two affected acceptances, two devices: two deliveries; replay adds none; generic text opens the undecided rows', async () => {
    const v = await create({ kind: 'decision', title: 'VAT rate is 19%', body: 'Use 19%.' });
    const trA = await acceptedReceiving('Invoice totals', [v.id]);
    const trB = await acceptedReceiving('Checkout totals', [v.id]);
    await drain();
    const s = await supersede(v.id, { title: 'VAT rate is 20%', body: 'Use 20%.' });
    await drain();
    // Replayed correction events plan nothing new.
    await db.su.query(
      `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
       SELECT tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload FROM outbox_events
        WHERE tenant_id = $1 AND event_type = 'KnowledgeItemSuperseded' AND payload->>'supersedes' = $2`,
      [tenant, v.id],
    );
    await drain();
    for (const k of ['d1', 'd2'] as const)
      expect(await rows(subs[k].id)).toMatchObject([
        {
          status: 'pending',
          episode: episode(v.id, s.id),
          record_type: 'knowledge_item',
          record_id: v.id,
        },
      ]);
    // Only the reviewer named on the acceptances: not the owner who corrected it, not a teammate.
    expect(await rows(subs.a1.id)).toEqual([]);
    expect(await rows(subs.c1.id)).toEqual([]);
    expect(await sender().runOnce()).toMatchObject({ claimed: 2, sent: 2 });
    for (const k of ['d1', 'd2'] as const) {
      expect(hits(subs[k].name)).toHaveLength(1);
      const payload = PushPayload.parse(B[k].decrypt(must(hits(subs[k].name)[0]).body));
      expect(payload).toEqual({
        title: 'AI Company OS',
        body: 'Accepted work you reviewed needs a look after a knowledge correction in Acme.',
        url: pathOf(v.id),
        tag: `knowledge_reopened:${v.id}`,
      });
      expect(JSON.stringify(payload)).not.toMatch(/VAT|rate|Use 2|Invoice|Checkout/);
    }
    // The click opens the version's undecided rows (both, shared with teammates).
    const [d] = await rows(subs.d1.id);
    expect(await action(dave, subs.d1.id, must(d).id)).toMatchObject({
      state: 'open',
      path: pathOf(v.id),
    });
    const undecided = KnowledgeAcceptedWork.parse(
      (await dave.get(`/v1/knowledge/${v.id}/accepted-work?review=undecided`, h).expect(200)).body,
    );
    expect(undecided.total).toBe(2);
    // Another tenant's user cannot read the delivery's action.
    await bob
      .at(native.publicUrl)
      .get(`/v1/me/push-subscriptions/${subs.d1.id}/deliveries/${must(d).id}/action`, h)
      .expect(404);
    // A teammate resolves one row: still open; the last one: the alert's action ends.
    await resolve(v.id, trA);
    expect(await action(dave, subs.d1.id, must(d).id)).toMatchObject({ state: 'open' });
    await resolve(v.id, trB);
    expect(await action(dave, subs.d1.id, must(d).id)).toMatchObject({
      state: 'ended',
      path: null,
    });
  });

  it('a teammate resolving the last relevant row, a restricted successor, suspension or opt-out before the retry suppresses it', async () => {
    for (const change of ['resolve', 'restricted', 'suspend', 'opt_out'] as const) {
      await db.su.query(`DELETE FROM push_deliveries WHERE tenant_id = $1`, [tenant]);
      push.seen.length = 0;
      const v = await create({ kind: 'decision', title: `Rule ${change}`, body: 'One.' });
      const tr = await acceptedReceiving(`Retry ${change}`, [v.id]);
      await drain();
      const s = await supersede(v.id, { body: 'Two.' });
      await drain();
      await db.su.query(
        `DELETE FROM push_deliveries WHERE tenant_id = $1 AND subscription_id <> $2`,
        [tenant, subs.d1.id],
      );
      push.respond(subs.d1.name, { status: 503, headers: { 'retry-after': '1' } });
      expect(await sender().runOnce()).toMatchObject({ claimed: 1, retried: 1 });
      if (change === 'resolve') await resolve(v.id, tr);
      if (change === 'restricted')
        await supersede(s.id, { body: 'Three.', classification: 'restricted' });
      if (change === 'suspend')
        await alice
          .post(
            `/v1/tenants/${tenant}/members/${ids.dave}/suspension`,
            { reason: 'Away' },
            { 'If-Match': `"${await memberVersion(must(ids.dave))}"` },
          )
          .expect(200);
      if (change === 'opt_out')
        await db.su.query(
          `UPDATE push_subscriptions SET kinds = ARRAY['task_review'] WHERE id = $1`,
          [subs.d1.id],
        );
      await drain();
      await due();
      await sender().runOnce();
      // Not sent again (skipped, or gone with a subscription the suspension removed), and the
      // restricted correction planned nothing for anyone.
      expect((await all()).filter((x) => x.status !== 'skipped')).toEqual([]);
      expect(hits(subs.d1.name)).toHaveLength(1); // only the 503
      if (change === 'suspend')
        await alice
          .post(
            `/v1/tenants/${tenant}/members/${ids.dave}/reinstatement`,
            { reason: 'Back' },
            { 'If-Match': `"${await memberVersion(must(ids.dave))}"` },
          )
          .expect(200);
      if (change === 'suspend' || change === 'opt_out') {
        // Resubscribe for the next round.
        await db.su.query(`DELETE FROM push_subscriptions WHERE tenant_id = $1`, [tenant]);
        subs.d1 = {
          id: await subscribe(dave, B.d1, `d1-${round}-${change}`),
          name: `d1-${round}-${change}`,
        };
      }
    }
  });

  it('a restricted successor plans nothing; a later head and an invalidated head are new episodes', async () => {
    const hidden = await create({ kind: 'decision', title: 'Payout day', body: 'Friday.' });
    await acceptedReceiving('Payout run', [hidden.id]);
    await drain();
    await supersede(hidden.id, { body: 'Thursday.', classification: 'restricted' });
    await drain();
    expect(await all()).toEqual([]);

    const v = await create({ kind: 'decision', title: 'Currency', body: 'EUR.' });
    await acceptedReceiving('Currency report', [v.id]);
    await drain();
    const s1 = await supersede(v.id, { body: 'EUR and GBP.' });
    await drain();
    const s2 = await supersede(s1.id, { body: 'EUR, GBP and CHF.' });
    await drain();
    await invalidate(s2.id, 'Currencies come from the ledger now');
    await drain();
    expect((await rows(subs.d1.id)).map((r) => r.episode)).toEqual([
      episode(v.id, s1.id),
      episode(v.id, s2.id),
      episode(v.id, s2.id, true),
    ]);
    // Only the latest episode is still current: the earlier ones are skipped at send.
    await sender().runOnce();
    expect((await rows(subs.d1.id)).map((r) => r.status)).toEqual(['skipped', 'skipped', 'sent']);
  });

  it('a different run of the same task never qualifies the reviewer; an invalidation and an interface publication do', async () => {
    const v = await create({ kind: 'decision', title: 'Discount cap', body: '10%.' });
    const t = await task('Discount export');
    const reviewed = await storedRun(t);
    const other = await storedRun(t);
    await search(other, [v.id]);
    await accept(t, reviewed);
    await drain();
    await supersede(v.id, { body: '15%.' });
    await drain();
    expect(await all()).toEqual([]);

    // A person's invalidation.
    const w = await create({ kind: 'decision', title: 'Export format', body: 'CSV.' });
    await acceptedReceiving('Format export', [w.id]);
    await drain();
    await invalidate(w.id, 'The export is JSON');
    await drain();
    expect((await rows(subs.d1.id)).map((r) => r.episode)).toEqual([
      `knowledge_reopened:${w.id}:invalidated`,
    ]);

    // Automatic: publishing Orders 1.1.0 supersedes the API-spec fact about 1.0.0.
    const fact = must(
      (
        await db.su.query<{ id: string }>(
          `SELECT id FROM knowledge_items WHERE origin_interface_version_id = $1`,
          [p.ordersV1],
        )
      ).rows[0],
    ).id;
    await acceptedReceiving('Orders client', [fact]);
    await drain();
    const v2 = (
      await alice
        .post(
          `/v1/interfaces/${p.ordersInterface}/versions`,
          { semanticVersion: '1.1.0', environments: ['staging'], contract: ordersWithPing() },
          h,
        )
        .then((r) => {
          if (r.status !== 201) throw new Error(JSON.stringify(r.body));
          return r;
        })
    ).body.id as string;
    await drain();
    const next = must(
      (
        await db.su.query<{ id: string }>(
          `SELECT id FROM knowledge_items WHERE origin_interface_version_id = $1`,
          [v2],
        )
      ).rows[0],
    ).id;
    expect((await rows(subs.d1.id)).map((r) => r.episode)).toContain(episode(fact, next));
    expect(await sender().runOnce()).toMatchObject({ sent: 4 });
  });
});
