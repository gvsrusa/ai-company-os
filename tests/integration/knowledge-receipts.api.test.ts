import { startNativeTools } from '../support/native-tool.js';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { pino } from 'pino';
import { NativeConnection, Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  InvitationCreated,
  KnowledgeItem,
  KnowledgeVersionReceipts,
  RunKnowledgeReceived,
} from '@aicos/contracts';
import { createDb, withRunTx, withTenantTx } from '@aicos/database';
import { spendLedgerTaskQueue } from '@aicos/domain';
import { createActivities, type Deps } from '../../apps/worker/src/activities.js';
import { workflowsPath } from '../../apps/worker/src/worker.js';
import {
  compareApiRead,
  startNative,
  stopNative,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { client, createTenant, TEST_ENVELOPE_KEY, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { call, ScriptedModel, waitForRun } from '../support/runtime.js';

/**
 * ADR-0160: knowledge receipts. A knowledge_search call records, with its success event, one
 * receipt per returned item version (position, version id, freshness at retrieval), so the run
 * inspector can say what the run received and the knowledge item can list the runs that received
 * it. Proven here through real worker runs: ten long results with a stale item past the event
 * preview, the same version returned again by a second call, a replayed call (the result was
 * lost after its commit), a rolled-back call, a call with no results and a historical call
 * recorded before receipts; then visibility after a restricting successor, for rows, totals and
 * pages, and tenant isolation.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
let api: RustTestApi;
let su: pg.Client;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
let tenant: string;
let agentId: string;
let model = new ScriptedModel(() => ({ content: 'unused' }));
const taskQueue = `knowledge-receipts-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];

/** Test hooks around the real runTool activity. */
const hooks: {
  /** After the call committed: runs, then the result is "lost" once (Temporal retries). */
  loseAfter?: (query: string) => Promise<void>;
} = {};
const contents: { query: string; content: string }[] = [];

type Item = ReturnType<typeof KnowledgeItem.parse>;
const create = async (body: Record<string, unknown>, who: ApiClient = dave): Promise<Item> =>
  KnowledgeItem.parse(
    (await who.post(`/v1/companies/${p.company}/knowledge`, body, h).expect(201)).body,
  );
const invite = async (who: ApiClient, role: string) => {
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
  );
  await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
};
const runView = async (who: ApiClient, runId: string, query = '') =>
  RunKnowledgeReceived.parse(
    await compareApiRead(
      migrated.get(who)!,
      who,
      `/v1/agent-runs/${runId}/knowledge-received${query}`,
      h,
    ),
  );
const itemView = async (who: ApiClient, id: string, query = '') =>
  KnowledgeVersionReceipts.parse(
    await compareApiRead(migrated.get(who)!, who, `/v1/knowledge/${id}/receipts${query}`, h),
  );
/** Every receipt of a run, following `next` with a small page. */
async function allRun(who: ApiClient, runId: string, limit: number) {
  const out: ReturnType<typeof RunKnowledgeReceived.parse>['items'] = [];
  let cursor: string | null = null;
  let total = -1;
  for (let i = 0; i < 50; i += 1) {
    const page = await runView(
      who,
      runId,
      `?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    if (total < 0) total = page.total;
    expect(page.total).toBe(total);
    expect(page.items.length).toBeLessThanOrEqual(limit);
    out.push(...page.items);
    cursor = page.next;
    if (!cursor) break;
  }
  return { items: out, total };
}

async function startWorker() {
  const wdb = createDb(pgUrl('aicos_worker', db.name), { max: 4 });
  const deps: Deps = {
    db: wdb,
    envelopeKey: TEST_ENVELOPE_KEY,
    modelFor: () => model,
    log: pino({ level: 'silent' }),
    loopbackIntegrations: true,
    secretKeyring: null,
  };
  const real = createActivities(deps);
  const tools = await startNativeTools(db.name);
  stops.push(tools.stop);
  const activities = {
    ...real,
    async runTool(input: Parameters<typeof real.runTool>[0]) {
      const r = await tools.execute(input);
      const query = String(input.call.arguments.query ?? '');
      contents.push({ query, content: r.content });
      const lose = hooks.loseAfter;
      if (lose && input.call.name === 'knowledge_search') {
        hooks.loseAfter = undefined;
        await lose(query);
        throw new Error('the tool result was lost after its commit (test)');
      }
      return r;
    },
  };
  const connection = await NativeConnection.connect({
    address: process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
  });
  const workers = await Promise.all(
    [taskQueue, spendLedgerTaskQueue(taskQueue)].map((tq) =>
      Worker.create({
        connection,
        namespace: 'aicos',
        taskQueue: tq,
        workflowsPath,
        activities,
        shutdownGraceTime: '2 seconds',
      }),
    ),
  );
  const running = workers.map((w) => w.run());
  stops.push(async () => {
    for (const w of workers) w.shutdown();
    await Promise.allSettled(running);
    await connection.close();
    await wdb.destroy();
  });
}

/** Starts a run of the researcher on a new task and waits for it to end. */
async function runOnce(title: string) {
  const task = await alice
    .post(`/v1/projects/${p.analyticsProject}/tasks`, { title }, h)
    .expect(201);
  await alice
    .post(
      `/v1/tasks/${task.body.id}/transitions`,
      { to: 'ready', reason: 'go' },
      { ...h, 'If-Match': '"1"' },
    )
    .expect(200);
  const run = AgentRun.parse(
    (await alice.post(`/v1/tasks/${task.body.id}/runs`, { agentId }, h).expect(202)).body,
  );
  const done = AgentRun.parse(
    await waitForRun(alice, tenant, run.id, (r) =>
      ['succeeded', 'failed', 'cancelled'].includes(r.state),
    ),
  );
  expect(done.state).toBe('succeeded');
  return done;
}
const events = async (runId: string) =>
  (
    await su.query<{ seq: number; type: string; payload: Record<string, unknown> }>(
      'SELECT seq, type, payload FROM run_events WHERE run_id = $1 ORDER BY seq',
      [runId],
    )
  ).rows;
const receiptRows = async (runId: string) =>
  (
    await su.query<{ event_seq: number; position: number; knowledge_item_id: string }>(
      'SELECT event_seq, position, knowledge_item_id FROM knowledge_receipts WHERE run_id = $1 ORDER BY event_seq, position',
      [runId],
    )
  ).rows;

const LONG = 'Field notes about the zebrafinch colony and its seed supply. '.repeat(45);
const items: Item[] = [];
let stale: Item;
let expired: Item;
let run1: string;
let run2: string;
let run3: string;
let run4: string;
const toolData = (content: string) =>
  JSON.parse(content.split('\n')[1] ?? '{}') as {
    truncated: boolean;
    items: { id: string; freshness: { status: string } }[];
  };

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue });
  native = await startNative(db.runtimeUrl);
  su = new pg.Client({ connectionString: db.superUrl });
  await su.connect();
  await startWorker();
  alice = await api.as('alice@alpha.test');
  migrated.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  dave = await api.as('dave@alpha.test');
  migrated.set(dave, client(native.publicUrl, 'dave@alpha.test'));
  carol = await api.as('carol@alpha.test');
  migrated.set(carol, client(native.publicUrl, 'carol@alpha.test'));
  bob = await api.as('bob@beta.test');
  migrated.set(bob, client(native.publicUrl, 'bob@beta.test'));
  tenant = await createTenant(alice, 'knowledge-receipts');
  await invite(dave, 'member');
  await invite(carol, 'auditor');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'knowledge-receipts-other') };
  const cur = (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200))
    .body as { version: number };
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['knowledge_search'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 6,
        maxToolCalls: 4,
        maxTotalTokens: 200_000,
        maxDurationSeconds: 120,
      },
      { ...h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);
  agentId = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'researcher',
          name: 'Rae',
          roleTitle: 'Researcher',
          instructions: 'Check company knowledge first.',
          allowedTools: ['knowledge_search'],
          modelRoute: 'test:scripted',
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  // Nine long entries titled with the query; a stale one and an expired one match only in the
  // body, so they rank last, past what the event preview holds.
  for (let i = 1; i <= 8; i += 1)
    items.push(await create({ kind: 'summary', title: `Zebrafinch note ${i}`, body: LONG }));
  expired = await create({
    kind: 'summary',
    title: 'Aviary schedule',
    body: `Expired: ${LONG}`,
    capturedAt: new Date(Date.now() - 40 * 86_400_000).toISOString(),
    validUntil: new Date(Date.now() - 86_400_000).toISOString(),
  });
  stale = await create({ kind: 'summary', title: 'Seed supplier', body: `Stale: ${LONG}` });
  await su.query(`UPDATE knowledge_items SET status = 'stale' WHERE id = $1`, [stale.id]);
  items.push(expired, stale);
  await create({ kind: 'summary', title: 'Quokka habitat', body: 'Quokkas live on Rottnest.' });
}, 180_000);
afterAll(async () => {
  for (const s of stops) await s();
  await su?.end();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('recording receipts with the success event', () => {
  it('records all ten long results, a repeated version and a replayed call once', async () => {
    let first = '';
    hooks.loseAfter = async (query) => {
      if (query !== 'zebrafinch') throw new Error(`unexpected call ${query}`);
      // A fresh search after this would return another set; the replay must not.
      await create({ kind: 'summary', title: 'Zebrafinch note 9', body: LONG });
      first = contents.at(-1)?.content ?? '';
    };
    model = new ScriptedModel((step) =>
      step === 0
        ? { toolCalls: [call('knowledge_search', { query: 'zebrafinch' })] }
        : step === 1
          ? { toolCalls: [call('knowledge_search', { query: 'Zebrafinch note 3' })] }
          : { content: 'Done.' },
    );
    run1 = (await runOnce('Research zebrafinches')).id;
    // The replayed call was given exactly the committed result.
    const zebra = contents.filter((c) => c.query === 'zebrafinch');
    expect(zebra).toHaveLength(2);
    expect(zebra[1]?.content).toBe(first);
    const data = toolData(first);
    expect(data.truncated).toBe(false);
    const order = data.items.map((i) => i.id);
    expect([...order].sort()).toEqual(items.map((i) => i.id).sort());
    // Body-only matches rank after the titled ones.
    expect(order.slice(8).sort()).toEqual([stale.id, expired.id].sort());
    expect(data.items.find((i) => i.id === stale.id)?.freshness.status).toBe('stale');

    const ev = await events(run1);
    const ok = ev.filter((e) => e.type === 'TOOL_SUCCEEDED');
    expect(ok).toHaveLength(2);
    expect(ev.filter((e) => e.type === 'TOOL_FAILED')).toHaveLength(0);
    // The stale item is past the bounded preview, but recorded.
    expect(String(ok[0]?.payload.resultPreview)).not.toContain(stale.id);
    expect(ok[0]?.payload.knowledgeReceipts).toEqual({ truncated: false });
    const rows = await receiptRows(run1);
    expect(rows).toHaveLength(11);
    expect(rows.slice(0, 10).map((r) => r.knowledge_item_id)).toEqual(order);
    expect(rows.slice(0, 10).map((r) => r.position)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(rows.every((r, i) => r.event_seq === (i < 10 ? ok[0]?.seq : ok[1]?.seq))).toBe(true);
    expect(rows[10]).toMatchObject({ position: 1, knowledge_item_id: items[2]?.id });

    const view = await runView(alice, run1);
    expect(view.total).toBe(11);
    expect(view.calls.map((c) => [c.eventSeq, c.recorded, c.received])).toEqual([
      [ok[0]?.seq, true, 10],
      [ok[1]?.seq, true, 1],
    ]);
    expect(view.items.find((r) => r.item.id === stale.id)).toMatchObject({
      position: order.indexOf(stale.id) + 1,
      atRetrieval: { status: 'stale', expired: false },
      item: { id: stale.id, status: 'stale' },
    });
    expect(view.items.find((r) => r.item.id === expired.id)).toMatchObject({
      atRetrieval: { status: 'current', expired: true, ageDays: 40 },
    });
  }, 120_000);

  it('stores references only: no title, body or excerpt column', async () => {
    const cols = (
      await su.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'knowledge_receipts'`,
      )
    ).rows.map((r) => r.column_name);
    expect(cols.sort()).toEqual(
      [
        'age_days',
        'company_id',
        'event_seq',
        'expired',
        'item_status',
        'knowledge_item_id',
        'position',
        'received_at',
        'run_id',
        'tenant_id',
      ].sort(),
    );
  });

  it('a rolled-back call leaves neither its event nor its receipts; the retry records once', async () => {
    await su.query(`
      CREATE SEQUENCE test_receipt_fail;
      CREATE FUNCTION test_receipt_fail() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = public AS $$
      BEGIN
        IF NEW.position = 1 AND nextval('test_receipt_fail') = 1 THEN
          RAISE EXCEPTION 'forced receipt failure (test)';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER test_receipt_fail BEFORE INSERT ON knowledge_receipts
        FOR EACH ROW EXECUTE FUNCTION test_receipt_fail();`);
    try {
      model = new ScriptedModel((step) =>
        step === 0
          ? { toolCalls: [call('knowledge_search', { query: 'quokka' })] }
          : { content: 'Done.' },
      );
      run2 = (await runOnce('Research quokkas')).id;
      const fired = await su.query<{ last_value: string }>(
        'SELECT last_value FROM test_receipt_fail',
      );
      expect(Number(fired.rows[0]?.last_value)).toBeGreaterThanOrEqual(2);
    } finally {
      await su.query(`DROP TRIGGER test_receipt_fail ON knowledge_receipts;
                      DROP FUNCTION test_receipt_fail(); DROP SEQUENCE test_receipt_fail;`);
    }
    const ev = await events(run2);
    expect(ev.filter((e) => e.type === 'TOOL_SUCCEEDED')).toHaveLength(1);
    expect(ev.filter((e) => e.type === 'TOOL_FAILED')).toHaveLength(0);
    expect(await receiptRows(run2)).toHaveLength(1);
    const view = await runView(alice, run2);
    expect(view.total).toBe(1);
    expect(view.calls).toHaveLength(1);
  }, 120_000);

  it('a call with no results is recorded as such, unlike a historical call', async () => {
    model = new ScriptedModel((step) =>
      step === 0
        ? { toolCalls: [call('knowledge_search', { query: 'pangolin' })] }
        : { content: 'Nothing found.' },
    );
    run3 = (await runOnce('Research pangolins')).id;
    const zero = await runView(alice, run3);
    expect(zero.total).toBe(0);
    expect(zero.items).toEqual([]);
    expect(zero.calls).toHaveLength(1);
    expect(zero.calls[0]).toMatchObject({ recorded: true, received: 0 });

    // A run whose knowledge_search success was recorded before receipts existed.
    model = new ScriptedModel(() => ({ content: 'Done without tools.' }));
    run4 = (await runOnce('Earlier research')).id;
    await su.query(
      `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
       SELECT tenant_id, company_id, id, 900, 'TOOL_SUCCEEDED',
              jsonb_build_object('tool', 'knowledge_search', 'resultPreview', '{"items":[]}')
         FROM agent_runs WHERE id = $1`,
      [run4],
    );
    const old = await runView(alice, run4);
    expect(old.total).toBe(0);
    expect(old.calls).toHaveLength(1);
    expect(old.calls[0]).toMatchObject({ eventSeq: 900, recorded: false, received: null });
    expect((await itemView(alice, items[0]?.id ?? '')).unrecordedSearches).toBe(1);
  }, 120_000);
});

describe('both views agree on committed receipts', () => {
  it('every run receipt appears on its version, and every version run in the run', async () => {
    const pairs = new Map<string, number>();
    for (const runId of [run1, run2, run3, run4]) {
      const { items: all, total } = await allRun(alice, runId, 3);
      expect(all).toHaveLength(total);
      for (const r of all) {
        const k = `${runId}|${r.item.id}`;
        pairs.set(k, (pairs.get(k) ?? 0) + 1);
      }
    }
    const ids = new Set([...pairs.keys()].map((k) => k.split('|')[1] ?? ''));
    let seen = 0;
    for (const id of ids) {
      const v = await itemView(alice, id);
      expect(v.items).toHaveLength(v.total);
      for (const r of v.items) {
        expect(pairs.get(`${r.runId}|${id}`)).toBe(r.receipts);
        expect(r.state).toBe('succeeded');
        seen += r.receipts;
      }
    }
    expect(seen).toBe([...pairs.values()].reduce((a, b) => a + b, 0));
    const third = await itemView(alice, items[2]?.id ?? '');
    expect(third.items).toHaveLength(1);
    expect(third.items[0]).toMatchObject({ runId: run1, receipts: 2, agentName: 'Rae' });
  });
});

describe('visibility (lower-privilege readers, other tenants)', () => {
  it('a restricting successor hides the version from rows, totals and pages', async () => {
    const target = items[2];
    if (!target) throw new Error('missing item');
    const cur = KnowledgeItem.parse(
      (await alice.get(`/v1/knowledge/${target.id}`, h).expect(200)).body,
    );
    const next = KnowledgeItem.parse(
      (
        await alice
          .patch(
            `/v1/knowledge/${target.id}`,
            { classification: 'restricted' },
            { ...h, 'If-Match': `"${cur.version}"` },
          )
          .expect(200)
      ).body,
    );
    expect(next.classification).toBe('restricted');

    // The owner still sees all eleven receipts.
    expect((await allRun(alice, run1, 4)).total).toBe(11);
    for (const who of [dave, carol]) {
      const first = await runView(who, run1);
      expect(first.total).toBe(9);
      expect(first.calls.map((c) => c.received)).toEqual([9, 0]);
      const paged = await allRun(who, run1, 2);
      expect(paged.total).toBe(9);
      expect(paged.items).toHaveLength(9);
      expect(paged.items.some((r) => r.item.id === target.id)).toBe(false);
      expect(JSON.stringify(first)).not.toContain(target.id);
      // The superseded version is still readable, but who received it is not disclosed.
      await who.get(`/v1/knowledge/${target.id}`, h).expect(200);
      const v = await itemView(who, target.id);
      expect(v).toMatchObject({ total: 0, items: [], next: null });
      await migrated.get(who)!.get(`/v1/knowledge/${next.id}/receipts`, h).expect(404);
    }
    const owner = await itemView(alice, target.id);
    expect(owner.total).toBe(1);
    expect(owner.items[0]?.receipts).toBe(2);
  });

  it('item pages are stable and bounded', async () => {
    model = new ScriptedModel((step) =>
      step === 0
        ? { toolCalls: [call('knowledge_search', { query: 'zebrafinch' })] }
        : { content: 'Done.' },
    );
    const again = (await runOnce('Research zebrafinches again')).id;
    const id = items[0]?.id ?? '';
    const p1 = await itemView(dave, id, '?limit=1');
    expect(p1.total).toBe(2);
    expect(p1.items[0]?.runId).toBe(again);
    expect(p1.next).not.toBeNull();
    const p2 = await itemView(dave, id, `?limit=1&cursor=${encodeURIComponent(p1.next ?? '')}`);
    expect(p2.items.map((r) => r.runId)).toEqual([run1]);
    expect(p2.next).toBeNull();
    const bad = await migrated
      .get(dave)!
      .get(`/v1/knowledge/${id}/receipts?cursor=nope`, h)
      .expect(400);
    expect(bad.body.code).toBe('invalid_cursor');
    const badRun = await migrated
      .get(dave)!
      .get(`/v1/agent-runs/${run1}/knowledge-received?cursor=x.y`, h)
      .expect(400);
    expect(badRun.body.code).toBe('invalid_cursor');
    await migrated
      .get(dave)!
      .get(`/v1/agent-runs/${run1}/knowledge-received?limit=101`, h)
      .expect(400);
  }, 120_000);

  it('the worker writes receipts only for its own run, event and readable versions', async () => {
    const wdb = createDb(pgUrl('aicos_worker', db.name), { max: 1 });
    const rdb = createDb(db.runtimeUrl, { max: 1 });
    try {
      const ok = (await events(run1)).find((e) => e.type === 'TOOL_SUCCEEDED');
      const zero = (await events(run3)).find((e) => e.type === 'TOOL_SUCCEEDED');
      const restricted = await create(
        { kind: 'summary', title: 'Restricted note', body: 'x', classification: 'restricted' },
        alice,
      );
      const row = (runId: string, eventSeq: number, item: string) => ({
        tenant_id: tenant,
        company_id: p.company,
        run_id: runId,
        event_seq: eventSeq,
        position: 9,
        knowledge_item_id: item,
        item_status: 'current' as const,
        age_days: 0,
        expired: false,
      });
      const attempt = (runId: string, r: ReturnType<typeof row>) =>
        withRunTx(wdb, { tenantId: tenant, runId }, (trx) =>
          trx.insertInto('knowledge_receipts').values(r).execute(),
        );
      const first = items[0]?.id ?? '';
      // Another run's receipts, from run 3's context.
      await expect(attempt(run3, row(run1, ok?.seq ?? 0, first))).rejects.toThrow(/row-level/);
      // An event that is not a knowledge_search success.
      await expect(attempt(run3, row(run3, 0, first))).rejects.toThrow(/row-level/);
      // A restricted version (the worker cannot read it).
      await expect(attempt(run3, row(run3, zero?.seq ?? 0, restricted.id))).rejects.toThrow(
        /row-level|foreign key/,
      );
      // Rows are immutable, and members cannot write them.
      await expect(
        su.query('UPDATE knowledge_receipts SET age_days = 1 WHERE run_id = $1', [run1]),
      ).rejects.toThrow();
      const userId = (await alice.get('/v1/me').expect(200)).body.id as string;
      await expect(
        withTenantTx(rdb, { tenantId: tenant, userId }, (trx) =>
          trx
            .insertInto('knowledge_receipts')
            .values(row(run3, zero?.seq ?? 0, first))
            .execute(),
        ),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await wdb.destroy();
      await rdb.destroy();
    }
  });

  it('another tenant and a non-member see nothing', async () => {
    const id = items[0]?.id ?? '';
    await migrated.get(bob)!.get(`/v1/agent-runs/${run1}/knowledge-received`, bh).expect(404);
    await migrated.get(bob)!.get(`/v1/knowledge/${id}/receipts`, bh).expect(404);
    // Bob is not a member of this tenant.
    const r1 = await migrated.get(bob)!.get(`/v1/agent-runs/${run1}/knowledge-received`, h);
    const r2 = await migrated.get(bob)!.get(`/v1/knowledge/${id}/receipts`, h);
    expect([403, 404]).toContain(r1.status);
    expect([403, 404]).toContain(r2.status);
    expect(JSON.stringify(r1.body)).not.toContain(id);
  });
});
