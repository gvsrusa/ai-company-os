import { createServer, type Server } from 'node:http';
import { createECDH } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  InvitationCreated,
  MemberList,
  PushDeliveryAction,
  PushPayload,
  PushSubscription,
  Task,
  TaskDetail,
  TrackerConflict,
  TrackerLink,
  TrackerSyncResult,
} from '@aicos/contracts';
import { GitHubRepositoryService, tenantSecretPrefix } from '@aicos/integrations';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { browser, startPushReceiver, type PushReceiver } from '../support/push-receiver.js';

/**
 * ADR-0163: a newly recorded GitHub Issues sync conflict (ADR-0158) as an opt-in browser push for
 * owners and admins who may resolve it. The stored conflict is the episode: one delivery per
 * opted-in subscription and conflict, a replayed detection event plans nothing new, and a later
 * conflict on the same link is its own episode. Resolve permission, the opt-in and the open state
 * are rechecked on send, retry and click; the lock screen names the company only and the click
 * opens that conflict's side-by-side form. GitHub is a local stand-in for its issues API; the push
 * service a scripted local server; PostgreSQL with RLS, Keycloak, the outbox relay and the sender
 * are real.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let relayDb: Kysely<DB>;
let push: PushReceiver;
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let dave: ApiClient; // member: reads the task, cannot resolve conflicts
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const B = { alice: browser(), carol: browser(), dave: browser() };

interface FakeIssue {
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  state_reason: string | null;
  labels: string[];
  updated_at: string;
}
const gh = {
  server: undefined as Server | undefined,
  url: '',
  issues: new Map<number, FakeIssue>(),
  next: 100,
  clock: 0,
  /** Requests GitHub received (reads included). */
  calls: 0,
};
const tick = () => new Date(Date.UTC(2026, 10, 17, 0, 0, ++gh.clock)).toISOString();
const raw = (i: FakeIssue) => ({
  ...i,
  html_url: `https://github.com/acme/orders/issues/${i.number}`,
  labels: i.labels.map((name) => ({ name })),
});
const touch = (n: number, change: Partial<FakeIssue>) => {
  const i = gh.issues.get(n);
  if (!i) throw new Error(`no issue ${n}`);
  Object.assign(i, change, { updated_at: tick() });
};

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const task = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body).task;
const sync = async (linkId: string) =>
  TrackerSyncResult.parse(
    (await dave.post(`/v1/tracker-links/${linkId}/sync`, {}, h).expect(200)).body,
  );
/** Change both sides of the linked issue, then sync: the conflict this records. */
async function conflictOnBothSides(title: string) {
  const t = await task(ids.task ?? '');
  await dave
    .patch(`/v1/tasks/${t.id}`, { title: `${title} (platform)` }, ifm(t.version))
    .expect(200);
  touch(100, { title: `${title} (tracker)` });
  const r = await sync(ids.link ?? '');
  expect(r.outcome).toBe('conflict');
  if (!r.conflict) throw new Error('no conflict');
  return r.conflict;
}
async function resolve(conflict: { id: string; version: number }) {
  TrackerConflict.parse(
    (
      await alice
        .post(
          `/v1/tracker-conflicts/${conflict.id}/resolve`,
          { side: 'platform' },
          ifm(conflict.version),
        )
        .expect(200)
    ).body,
  );
  expect((await sync(ids.link ?? '')).outcome).toBe('in_sync');
}

const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sender = () => api.app.get(PushSender);
let n = 0;
async function subscribe(
  who: ApiClient,
  b: ReturnType<typeof browser>,
  name: string,
  kinds = ['tracker_conflict'],
) {
  const r = await who
    .post(
      '/v1/me/push-subscriptions',
      { endpoint: `https://push.example.test/${name}`, keys: b.keys, kinds },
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
const rows = async (sub: string) =>
  (
    await db.su.query<{
      id: string;
      status: string;
      reason: string | null;
      episode: string;
      record_id: string;
    }>(
      `SELECT id, status, reason, episode, record_id FROM push_deliveries WHERE subscription_id = $1 ORDER BY created_at, id`,
      [sub],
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
const memberVersion = async (userId: string) =>
  MemberList.parse((await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body).items.find(
    (m) => m.userId === userId,
  )?.version;
let subs: Record<'alice' | 'carol' | 'dave', string> & Record<'an' | 'cn' | 'dn', string>;

beforeAll(async () => {
  gh.server = createServer((req, res) => {
    gh.calls += 1;
    const path = (req.url ?? '').split('?')[0] ?? '';
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    let data = '';
    req.on('data', (c: Buffer) => (data += c.toString('utf8')));
    req.on('end', () => {
      const m = /^\/repos\/acme\/orders\/issues(?:\/(\d+))?$/.exec(path);
      if (!m) return reply(404, { message: 'Not Found' });
      const body = data ? (JSON.parse(data) as Partial<FakeIssue> & { labels?: string[] }) : {};
      if (req.method === 'POST' && !m[1]) {
        const i: FakeIssue = {
          number: gh.next++,
          title: body.title ?? '',
          body: body.body ?? null,
          state: 'open',
          state_reason: null,
          labels: body.labels ?? [],
          updated_at: tick(),
        };
        gh.issues.set(i.number, i);
        return reply(201, raw(i));
      }
      const i = m[1] ? gh.issues.get(Number(m[1])) : undefined;
      if (!i) return reply(404, { message: 'Not Found' });
      if (req.method === 'GET') return reply(200, raw(i));
      if (req.method === 'PATCH') {
        Object.assign(i, body, { updated_at: tick() });
        return reply(200, raw(i));
      }
      return reply(405, { message: 'Method Not Allowed' });
    });
  });
  await new Promise<void>((r) => gh.server?.listen(0, '127.0.0.1', r));
  gh.url = `http://127.0.0.1:${(gh.server.address() as AddressInfo).port}`;
  push = await startPushReceiver();
  const vapid = createECDH('prime256v1');
  vapid.generateKeys();
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startApi(db, {
    github: (token) => new GitHubRepositoryService(token, fetch, gh.url),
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
  tenant = await createTenant(alice, 'tracker-push');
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
  ids.ghVar = `${tenantSecretPrefix(tenant)}GH_TOKEN`;
  process.env[ids.ghVar] = 'test-only-token';
  ids.connection = (
    await alice
      .post(
        `/v1/companies/${p.company}/connections`,
        { displayName: 'GitHub', credentialRef: `env:${ids.ghVar}` },
        h,
      )
      .expect(201)
  ).body.id;
  await db.su.query(
    `UPDATE connections SET status = 'active', account_login = 'acme-bot', last_verified_at = now() WHERE id = $1`,
    [ids.connection],
  );
  ids.repo = (
    await alice
      .post(
        `/v1/applications/${p.commerceApp}/repositories`,
        { url: 'https://github.com/acme/orders' },
        h,
      )
      .expect(201)
  ).body.id;
  await db.su.query(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [ids.repo, ids.connection],
  );
  const t = Task.parse(
    (
      await dave
        .post(
          `/v1/projects/${p.commerceProject}/tasks`,
          { title: 'Add refunds', description: 'Refunds body' },
          h,
        )
        .expect(201)
    ).body,
  );
  ids.task = t.id;
  const l = TrackerLink.parse(
    (
      await dave
        .post(`/v1/tasks/${t.id}/tracker-link`, { repositoryId: ids.repo, createIssue: true }, h)
        .expect(201)
    ).body,
  );
  expect(l.conflictPolicy).toBe('manual');
  ids.link = l.id;
  await drain();
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await relayDb?.destroy();
  await api?.close();
  await db?.drop();
  await push?.close();
  await new Promise((r) => gh.server?.close(r));
  if (ids.ghVar) Reflect.deleteProperty(process.env, ids.ghVar);
});

beforeEach(async () => {
  await db.su.query(`DELETE FROM push_subscriptions WHERE tenant_id = $1`, [tenant]);
  n += 1;
  subs = {
    an: `a${n}`,
    cn: `c${n}`,
    dn: `d${n}`,
    alice: '',
    carol: '',
    dave: '',
  };
  subs.alice = await subscribe(alice, B.alice, subs.an);
  subs.carol = await subscribe(carol, B.carol, subs.cn);
  subs.dave = await subscribe(dave, B.dave, subs.dn);
  push.seen.length = 0;
});

describe('tracker conflict alerts (ADR-0163)', () => {
  it('one delivery per resolver and conflict; a replayed event plans nothing new; generic text opens the form', async () => {
    const c = await conflictOnBothSides('Refunds');
    await drain();
    for (const s of [subs.alice, subs.carol])
      expect(await rows(s)).toMatchObject([
        { status: 'pending', episode: `tracker_conflict:${c.id}`, record_id: c.id },
      ]);
    // A member reads the task but cannot resolve conflicts: nothing is planned for them.
    expect(await rows(subs.dave)).toEqual([]);
    // The detection event replayed.
    await db.su.query(
      `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
       SELECT tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload FROM outbox_events
        WHERE tenant_id = $1 AND event_type = 'TrackerConflictDetected' AND payload->>'conflictId' = $2`,
      [tenant, c.id],
    );
    await drain();
    expect(await rows(subs.alice)).toHaveLength(1);
    expect(await sender().runOnce()).toMatchObject({ claimed: 2, sent: 2 });
    const payload = PushPayload.parse(B.alice.decrypt(hits(subs.an)[0]!.body));
    expect(payload).toEqual({
      title: 'AI Company OS',
      body: 'A GitHub issue sync conflict waits for a decision in Acme.',
      url: `/t/${tenant}/task/${ids.task}?tab=evidence#conflict-${c.id}`,
      tag: `tracker_conflict:${c.id}`,
    });
    expect(JSON.stringify(payload)).not.toMatch(/tracker\)|platform\)|Refunds/);
    const [d] = await rows(subs.alice);
    expect(await action(alice, subs.alice, d!.id)).toMatchObject({
      state: 'open',
      path: payload.url,
    });
    await resolve(c);
    expect(await action(alice, subs.alice, d!.id)).toMatchObject({ state: 'ended', path: null });
  });

  it('A resolved while its retry waits, B opened on the same link: A skips and ends, B opens its own form', async () => {
    push.respond(subs.an, { status: 503, headers: { 'retry-after': '1' } });
    const a = await conflictOnBothSides('Partial refunds');
    await drain();
    await db.su.query(`DELETE FROM push_deliveries WHERE subscription_id = $1`, [subs.carol]);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, retried: 1 });
    const [da] = await rows(subs.alice);
    expect(da).toMatchObject({ status: 'pending', episode: `tracker_conflict:${a.id}` });
    await resolve(a);
    const b = await conflictOnBothSides('Partial refunds again');
    expect(b.id).not.toBe(a.id);
    await drain();
    await db.su.query(
      `UPDATE push_deliveries SET not_before = now() - interval '1 second' WHERE subscription_id = $1`,
      [subs.alice],
    );
    expect(await sender().runOnce()).toMatchObject({ claimed: 3, sent: 2, skipped: 1 });
    const after = await rows(subs.alice);
    expect(after).toHaveLength(2);
    expect(after[0]).toMatchObject({ id: da!.id, status: 'skipped' });
    expect(after[1]).toMatchObject({ status: 'sent', episode: `tracker_conflict:${b.id}` });
    expect(await action(alice, subs.alice, da!.id)).toMatchObject({ state: 'ended', path: null });
    expect(await action(alice, subs.alice, after[1]!.id)).toMatchObject({
      state: 'open',
      path: `/t/${tenant}/task/${ids.task}?tab=evidence#conflict-${b.id}`,
    });
    await resolve(b);
  });

  it('role loss, suspension and opt-out are rechecked at send', async () => {
    const c = await conflictOnBothSides('Rechecks');
    await drain();
    // carol loses the admin role; alice turns the kind off on her browser.
    await db.su.query(
      `UPDATE memberships SET role = 'member' WHERE tenant_id = $1 AND user_id = $2`,
      [tenant, ids.carol],
    );
    // (The browser's opt-in as a re-subscription with fewer kinds stores; the endpoint here is
    // the local receiver, so the stored kinds are changed directly.)
    await db.su.query(`UPDATE push_subscriptions SET kinds = ARRAY['approval'] WHERE id = $1`, [
      subs.alice,
    ]);
    expect(await sender().runOnce()).toMatchObject({ sent: 0 });
    // carol's delivery is not sent (skipped, or gone with a subscription her role change removed).
    expect((await rows(subs.carol)).filter((r) => r.status !== 'skipped')).toEqual([]);
    expect((await rows(subs.alice))[0]).toMatchObject({
      status: 'skipped',
      reason: 'kind turned off',
    });
    expect(hits(subs.an)).toHaveLength(0);
    expect(hits(subs.cn)).toHaveLength(0);
    await db.su.query(
      `UPDATE memberships SET role = 'admin' WHERE tenant_id = $1 AND user_id = $2`,
      [tenant, ids.carol],
    );
    await resolve(c);

    // Suspension: an admin suspended after planning is not alerted.
    const d = await conflictOnBothSides('Suspended');
    await drain();
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.carol}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await memberVersion(ids.carol ?? '')}"` },
      )
      .expect(200);
    await sender().runOnce();
    const cs = await rows(subs.carol);
    expect(
      cs.filter((r) => r.episode === `tracker_conflict:${d.id}` && r.status !== 'skipped'),
    ).toEqual([]);
    expect(hits(subs.cn)).toHaveLength(0);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.carol}/reinstatement`,
        { reason: 'Back on the team', confirmRole: 'admin' },
        { 'If-Match': `"${await memberVersion(ids.carol ?? '')}"` },
      )
      .expect((r) => {
        if (r.status !== 200) throw new Error(JSON.stringify(r.body));
      });
    await resolve(d);
  });
});
