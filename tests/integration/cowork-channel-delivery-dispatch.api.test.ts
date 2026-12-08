import { createHmac, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ChannelAdapterChallengeCreated,
  ChannelAdapterOverview,
  ChannelDeliveryPass,
  InvitationCreated,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { CREDS, PROPOSED_RESOLVER, REFS, adapterEnv } from '../support/channel-adapters.js';

/**
 * Batch 7 provider delivery dispatch (ADR-0232; Cowork 21 DingTalk leaves). The delivery drain
 * dispatches a queued attempt by its stored account and provider, rechecks the binding under
 * lock, and sends a DingTalk record link as an action card with a plain-text fallback only after a
 * definite, fallback-eligible refusal — one logical delivery row either way. Real PostgreSQL (RLS
 * as app_runtime), Keycloak tokens and the Rust API against a scripted DingTalk loopback stand-in
 * that records every request (nothing reaches a provider; nothing is qualified).
 *
 * Setup notes: the binding's challenge is created through the API and claimed through the
 * authenticated DingTalk ingress (with the proposed 0235 endpoint resolver installed, as the
 * Cowork 21 suite does). No product path confirms a non-Telegram binding or queues a
 * non-Telegram attempt yet (Slice 21 follow-up / 21b), so the superuser inserts the binding — as
 * bob, through the real 0217/0235 binding triggers — and each queued attempt (through the 0235
 * attempt identity trigger). The drain itself runs only through the API's retry route.
 */
type Mode = 'accept' | 'refuse' | 'limit' | 'timeout' | 'drop' | 'deliver_text_after_refusal';
const ding = {
  url: '',
  tokenOk: true,
  /** Scripted answers to the next batch sends, in order; then `accept`. */
  script: [] as Mode[],
  sends: [] as { msgKey: string; userIds: string[]; param: Record<string, string> }[],
  tokens: 0,
};

let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient;
let bob: ApiClient;
let carol: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let binding = '';
let account = '';
let conversationRef = '';
let server: ReturnType<typeof createServer>;
const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.su.query(text, values)).rows as T[];
const base = (provider: string) => `/v1/companies/${p.company}/channels/${provider}`;
const retry = async () =>
  ChannelDeliveryPass.parse(
    (await alice.post(`${base('dingtalk')}/deliveries/retry`, {}, h).expect(200)).body,
  );

function reply(res: ServerResponse, status: number, body: unknown, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}
async function read(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  return (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
}

async function startDing() {
  server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://stand-in');
      const body = await read(req);
      if (url.pathname === '/v1.0/oauth2/accessToken') {
        ding.tokens++;
        return ding.tokenOk &&
          body.appKey === CREDS.DING_CLIENT &&
          body.appSecret === CREDS.DING_SECRET
          ? reply(res, 200, { accessToken: 'ding-token', expireIn: 7200 })
          : reply(res, 400, { code: 'invalidClientSecret' });
      }
      if (url.pathname === '/v1.0/robot/oToMessages/batchSend') {
        ding.sends.push({
          msgKey: String(body.msgKey),
          userIds: body.userIds as string[],
          param: JSON.parse(String(body.msgParam)) as Record<string, string>,
        });
        const mode = ding.script.shift() ?? 'accept';
        switch (mode) {
          case 'accept':
          case 'deliver_text_after_refusal':
            return reply(res, 200, { processQueryKey: `pq-${ding.sends.length}` });
          case 'refuse':
            return reply(res, 400, { code: 'invalidParameter', message: 'card template' });
          case 'limit':
            return reply(res, 429, { code: 'Throttling' }, { 'retry-after': '120' });
          case 'timeout':
            await new Promise((r) => setTimeout(r, 11_500));
            return reply(res, 200, { processQueryKey: 'too-late' });
          case 'drop':
            req.socket.destroy();
            return;
        }
      }
      return reply(res, 404, { error: 'not found' });
    })();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  ding.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Queue one attempt on bob's DingTalk binding (see the setup note). */
async function enqueue(body: string, recordPath: string | null) {
  const [row] = await q<{ id: string }>(
    `INSERT INTO channel_outbound_attempts (tenant_id, company_id, account_id, binding_id,
        conversation_ref_id, purpose, body, record_path)
     VALUES ($1,$2,$3,$4,$5,'status',$6,$7) RETURNING id::text`,
    [tenant, p.company, account, binding, conversationRef, body, recordPath],
  );
  return row!.id;
}
const attempt = async (id: string) =>
  (
    await q<{
      state: string;
      attempt_count: number;
      reason: string | null;
      provider_status: number | null;
      provider_message_ref: string | null;
      body: string | null;
      not_before_future: boolean | null;
    }>(
      `SELECT state, attempt_count, reason, provider_status, provider_message_ref, body,
              not_before > now() AS not_before_future
         FROM channel_outbound_attempts WHERE id=$1`,
      [id],
    )
  )[0]!;
/** Every attempt of the binding is one logical delivery row. */
const rows = async () =>
  Number(
    (
      await q<{ n: string }>(
        `SELECT count(*) n FROM channel_outbound_attempts WHERE binding_id=$1`,
        [binding],
      )
    )[0]!.n,
  );

beforeAll(async () => {
  await startDing();
  db = await createTestDatabase();
  const standInEnv = adapterEnv({ url: ding.url, sends: [], close: async () => {} });
  api = await startRustApi(db, {
    taskQueue: `delivery-dispatch-idle-${randomUUID()}`,
    env: { ...standInEnv, DINGTALK_API_URL: ding.url, APP_BASE_URL: 'http://localhost:3000' },
  });
  alice = await api.as('alice@alpha.test');
  bob = await api.as('bob@beta.test');
  carol = await api.as('carol@alpha.test');
  tenant = await createTenant(alice, 'delivery-dispatch');
  h = { 'X-Tenant-Id': tenant };
  for (const [who, role] of [
    [bob, 'member'],
    [carol, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  // The company's DingTalk account, verified by its credential check against the stand-in.
  await alice
    .put(base('dingtalk'), { credentials: REFS.dingtalk, expectedVersion: 0 }, h)
    .expect(200);
  await alice.post(`${base('dingtalk')}/tests`, { operation: 'credential_check' }, h).expect(200);
  await db.su.query(PROPOSED_RESOLVER);
  const overview = ChannelAdapterOverview.parse(
    (await alice.get(base('dingtalk'), h).expect(200)).body,
  );
  account = overview.account!.id;
  // bob pairs one-to-one conversation cid-bob: the challenge through the API, the claim through
  // the signed DingTalk callback.
  const c = ChannelAdapterChallengeCreated.parse(
    (
      await bob
        .post(
          `${base('dingtalk')}/challenges`,
          { projectId: p.commerceProject, commands: ['status'] },
          h,
        )
        .expect(201)
    ).body,
  );
  const ts = String(Date.now());
  const sign = createHmac('sha256', CREDS.DING_SECRET)
    .update(`${ts}\n${CREDS.DING_SECRET}`)
    .digest('base64');
  const raw = JSON.stringify({
    msgId: `m-${randomUUID()}`,
    msgtype: 'text',
    conversationId: 'cid-bob',
    conversationType: '1',
    senderStaffId: 'staff-bob',
    text: { content: c.pairText },
    createAt: Date.now(),
  });
  await api.anon
    .post(overview.account!.ingressPath!, raw, {
      'content-type': 'application/json',
      timestamp: ts,
      sign,
    })
    .expect(200);
  const [claimed] = await q<{ state: string; actor: string; conv: string; user_id: string }>(
    `SELECT state, claimed_actor_ref_id::text actor, claimed_conversation_ref_id::text conv,
            user_id::text FROM channel_binding_challenges WHERE id=$1`,
    [c.id],
  );
  expect(claimed!.state).toBe('claimed');
  conversationRef = claimed!.conv;
  // Confirmation of a non-Telegram binding has no product route yet: bob's binding is inserted
  // through the real binding triggers (claimed challenge, current membership revision).
  const client = db.su;
  {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.user_id',$1,true)`, [claimed!.user_id]);
    // 0226's pairing receipt is Telegram-only (bot_id NOT NULL); non-Telegram pairing receipts
    // are the open Slice 21 / 0244 work, so that one audit trigger is off for this insert only.
    await client.query(
      `ALTER TABLE channel_bindings DISABLE TRIGGER channel_bindings_pairing_record`,
    );
    const [m] = (
      await client.query<{ version: number }>(
        `SELECT version FROM memberships WHERE tenant_id=$1 AND user_id=$2`,
        [tenant, claimed!.user_id],
      )
    ).rows;
    binding = (
      await client.query<{ id: string }>(
        `INSERT INTO channel_bindings (tenant_id, company_id, provider, account_id, actor_ref_id,
            conversation_ref_id, project_id, user_id, challenge_id, commands, membership_version)
         VALUES ($1,$2,'dingtalk',$3,$4,$5,$6,$7,$8,ARRAY['status'],$9) RETURNING id::text`,
        [
          tenant,
          p.company,
          account,
          claimed!.actor,
          claimed!.conv,
          p.commerceProject,
          claimed!.user_id,
          c.id,
          m!.version,
        ],
      )
    ).rows[0]!.id;
    await client.query(
      `ALTER TABLE channel_bindings ENABLE TRIGGER channel_bindings_pairing_record`,
    );
    await client.query('COMMIT');
  }
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
  server?.closeAllConnections();
  server?.close();
});

const link = () => `http://localhost:3000/t/${tenant}/p/${p.commerceProject}`;
const path = () => `/t/${tenant}/p/${p.commerceProject}`;

describe('Batch 7 provider delivery dispatch: DingTalk card and fallback', () => {
  it('sends a record link as one card; acceptance is recorded, never counted as delivery', async () => {
    ding.sends.length = 0;
    const id = await enqueue('Commerce: 2 open task(s).', path());
    const pass = await retry();
    expect(pass).toMatchObject({ delivered: 0, unknown: 1, rejected: 0, heldBecause: null });
    expect(ding.sends.map((s) => s.msgKey)).toEqual(['sampleActionCard']);
    expect(ding.sends[0]!.param.singleURL).toBe(link());
    expect(ding.sends[0]!.userIds).toEqual(['cid-bob']);
    expect(await attempt(id)).toMatchObject({
      state: 'unknown',
      attempt_count: 1,
      reason: 'card_accepted',
      provider_message_ref: null,
      body: null,
    });
    // Never resent: another pass sends nothing.
    await retry();
    expect(ding.sends).toHaveLength(1);
  });

  it('falls back to plain text with the sign-in link only after a definite card refusal', async () => {
    ding.sends.length = 0;
    ding.script = ['refuse', 'deliver_text_after_refusal'];
    const before = await rows();
    const id = await enqueue('Commerce: 3 open task(s).', path());
    await retry();
    expect(ding.sends.map((s) => s.msgKey)).toEqual(['sampleActionCard', 'sampleText']);
    expect(ding.sends[1]!.param.content).toContain(link());
    expect(await attempt(id)).toMatchObject({
      state: 'unknown',
      attempt_count: 2,
      reason: 'card_refused_text_accepted',
      provider_status: 200,
    });
    expect(await rows()).toBe(before + 1);
  });

  it('plain text without a record goes out as text, once', async () => {
    ding.sends.length = 0;
    const id = await enqueue('This chat is connected.', null);
    await retry();
    expect(ding.sends.map((s) => s.msgKey)).toEqual(['sampleText']);
    expect(await attempt(id)).toMatchObject({
      state: 'unknown',
      attempt_count: 1,
      reason: 'provider_accepted',
    });
  });

  it('bad credentials reject the delivery with no card and no fallback', async () => {
    ding.sends.length = 0;
    ding.tokenOk = false;
    try {
      const id = await enqueue('Commerce: 4 open task(s).', path());
      const pass = await retry();
      expect(pass.rejected).toBe(1);
      expect(ding.sends).toHaveLength(0);
      expect(await attempt(id)).toMatchObject({
        state: 'rejected',
        attempt_count: 1,
        reason: 'token_rejected',
        provider_status: 401,
      });
    } finally {
      ding.tokenOk = true;
    }
  });

  it('an uncertain card (connection dropped) is never followed by a second message', async () => {
    ding.sends.length = 0;
    ding.script = ['drop'];
    const id = await enqueue('Commerce: 5 open task(s).', path());
    const pass = await retry();
    expect(pass.unknown).toBe(1);
    expect(ding.sends).toHaveLength(1);
    expect(await attempt(id)).toMatchObject({
      state: 'unknown',
      attempt_count: 1,
      reason: 'card_outcome_unknown',
    });
    await retry();
    expect(ding.sends).toHaveLength(1);
  });

  it('a card that times out stays unknown and is not resent', async () => {
    ding.sends.length = 0;
    ding.script = ['timeout'];
    const id = await enqueue('Commerce: 6 open task(s).', path());
    await retry();
    expect(ding.sends).toHaveLength(1);
    expect(await attempt(id)).toMatchObject({ state: 'unknown', reason: 'card_outcome_unknown' });
    await retry();
    expect(ding.sends).toHaveLength(1);
  }, 30_000);

  it('a rate limit holds the whole account until it passes, then sends once', async () => {
    ding.sends.length = 0;
    ding.script = ['limit'];
    const id = await enqueue('Commerce: 7 open task(s).', path());
    const other = await enqueue('Second message.', null);
    const first = await retry();
    expect(first).toMatchObject({ rateLimited: 1, delivered: 0 });
    expect(await attempt(id)).toMatchObject({
      state: 'queued',
      reason: 'rate_limited',
      provider_status: 429,
      not_before_future: true,
    });
    // The account waits: neither the limited attempt nor the next one is sent.
    const held = await retry();
    expect(held.heldBecause).toBe('rate_limited');
    expect(ding.sends).toHaveLength(1);
    expect((await attempt(other)).state).toBe('queued');
    // When the backoff has passed, each goes out once.
    await q(`UPDATE channel_outbound_attempts SET not_before=now() WHERE id=$1`, [id]);
    await retry();
    expect(ding.sends.map((s) => s.msgKey)).toEqual([
      'sampleActionCard',
      'sampleActionCard',
      'sampleText',
    ]);
    expect(await attempt(id)).toMatchObject({ state: 'unknown', reason: 'card_accepted' });
    expect((await attempt(other)).reason).toBe('provider_accepted');
  });

  it('a disconnected binding fences its queued attempt before anything leaves', async () => {
    ding.sends.length = 0;
    const id = await enqueue('Commerce: 8 open task(s).', path());
    // Disconnected out of band (as a concurrent disconnect would leave it before the drain); the
    // Telegram-only 0226 pairing receipt trigger is off for this one statement (see setup).
    await q('BEGIN');
    await q(`ALTER TABLE channel_bindings DISABLE TRIGGER channel_bindings_pairing_record`);
    await q(
      `UPDATE channel_bindings SET status='disconnected', revision=revision+1,
              disconnected_at=now(), disconnected_by=user_id WHERE id=$1`,
      [binding],
    );
    await q(`ALTER TABLE channel_bindings ENABLE TRIGGER channel_bindings_pairing_record`);
    await q('COMMIT');
    const pass = await retry();
    expect(pass.fenced).toBe(1);
    expect(ding.sends).toHaveLength(0);
    expect(await attempt(id)).toMatchObject({
      state: 'fenced',
      reason: 'binding_disconnected',
      attempt_count: 0,
      body: null,
    });
  });
});

describe('Batch 7 provider delivery retry: refusals', () => {
  it('only owners and admins of the tenant run a pass; other providers and tenants are missing', async () => {
    await bob.post(`${base('dingtalk')}/deliveries/retry`, {}, h).expect(403);
    await carol.post(`${base('dingtalk')}/deliveries/retry`, {}, h).expect(403);
    await alice.post(`${base('slack')}/deliveries/retry`, {}, h).expect(404);
    await alice.post(`${base('nope')}/deliveries/retry`, {}, h).expect(404);
    const other = await createTenant(bob, 'delivery-other');
    await bob
      .post(`${base('dingtalk')}/deliveries/retry`, {}, { 'X-Tenant-Id': other })
      .expect(404);
  });
});
