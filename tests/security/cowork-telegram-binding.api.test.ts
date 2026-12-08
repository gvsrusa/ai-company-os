import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { ChannelBindingDisconnected, ChannelHandoff, TelegramChannelSetup } from '@aicos/contracts';
import { createTenant } from '../support/api.js';
import { startRustApi } from '../support/native-api.js';
import {
  WEBHOOK_SECRET,
  telegramEnv,
  telegramWorld,
  type TelegramWorld,
} from '../support/telegram.js';

/**
 * Cowork 20 security negatives (ADR-0232), real Keycloak principals and RLS under app_runtime:
 * webhook authentication, bot/user/chat substitution, stale and repeated updates, challenge
 * replay, cross-account redemption, forwarded handoffs and record links, provider 429 and
 * ambiguous sends, membership loss, disconnect during delivery, wrong roles, foreign tenants and
 * mixed scopes. Nothing reaches Telegram: the adapter only talks to a loopback stand-in.
 */
let w: TelegramWorld;
const eve = { id: 7001, username: 'eve_tg' };
const mallory = { id: 7002, username: 'mallory_tg' };
const version = async (user: string) =>
  (
    await w.q<{ version: number }>(
      'SELECT version FROM memberships WHERE tenant_id=$1 AND user_id=$2',
      [w.tenant, user],
    )
  )[0]!.version;

beforeAll(async () => {
  w = await telegramWorld('tg-sec');
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Cowork 20 webhook authentication', () => {
  it('refuses a wrong, missing or foreign secret and unknown endpoints, recording nothing', async () => {
    const u = w.message(eve, '/status');
    expect((await w.deliver(u, 'wrong-secret').expect(401)).body.code).toBe('unauthenticated');
    await w.deliver(u, null).expect(401);
    await w.deliver(u, WEBHOOK_SECRET, `/webhooks/telegram/${randomUUID()}`).expect(401);
    await w.deliver(u, WEBHOOK_SECRET, '/webhooks/telegram/not-a-uuid').expect(401);
    const seen = await w.q('SELECT 1 FROM channel_inbound_updates');
    expect(seen).toEqual([]);
  });

  it('rejects a body that is not an update only after authentication', async () => {
    await w.deliver({ hello: 'world' }, 'wrong-secret').expect(401);
    await w.deliver({ hello: 'world' }).expect(400);
  });

  it('an unverified bot (adapter not qualified) accepts no update and sends nothing', async () => {
    // A deployment whose adapter would reach a non-loopback destination: not qualified.
    const sends = w.standIn.sends.length;
    const live = await startRustApi(w.db, {
      env: { ...telegramEnv(w.standIn, 'https://api.telegram.org') },
    });
    try {
      const alice = await live.as('alice@alpha.test');
      const view = TelegramChannelSetup.parse((await alice.get(w.base, w.h).expect(200)).body);
      expect(view.adapter.available).toBe(false);
      // Re-saving there leaves the bot unverified with the reason, and no request leaves.
      const saved = TelegramChannelSetup.parse(
        (
          await alice
            .put(
              w.base,
              {
                tokenRef: 'env:TG_STANDIN_TOKEN',
                webhookSecretRef: 'env:TG_STANDIN_WEBHOOK',
                expectedVersion: view.bot!.version,
              },
              w.h,
            )
            .expect(200)
        ).body,
      );
      expect(saved.bot).toMatchObject({
        status: 'unverified',
        verificationNote: 'adapter_not_qualified',
      });
      await live.anon
        .post(w.webhookPath, w.message(eve, '/status'), {
          'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET,
        })
        .expect(401);
      const r = await alice
        .post(`${w.base}/challenges`, { projectId: w.p.commerceProject, commands: ['status'] }, w.h)
        .expect(409);
      expect(r.body.code).toBe('channel_bot_unverified');
      // Verify again through the stand-in deployment.
      await w.alice
        .put(
          w.base,
          {
            tokenRef: 'env:TG_STANDIN_TOKEN',
            webhookSecretRef: 'env:TG_STANDIN_WEBHOOK',
            expectedVersion: saved.bot!.version,
          },
          w.h,
        )
        .expect(200);
    } finally {
      await live.close();
    }
    expect(w.standIn.sends.length).toBe(sends);
  });
});

describe('Cowork 20 challenges and identity', () => {
  it('a claimed code cannot be replayed, and another account cannot confirm it', async () => {
    const c = await w.challenge(w.dave, ['status']);
    await w.deliver(w.message(eve, c.startCommand)).expect(200);
    const replay = await w.deliver(w.message(mallory, c.startCommand)).expect(200);
    expect(replay.body.disposition).toBe('challenge_invalid');
    const confirm = { externalUserId: eve.id, chatId: eve.id };
    // Cross-account: the owner, an auditor and a foreign tenant see nothing to confirm.
    await w.alice.post(`/v1/channel-challenges/${c.id}/confirm`, confirm, w.h).expect(404);
    await w.carol.post(`/v1/channel-challenges/${c.id}/confirm`, confirm, w.h).expect(403);
    await w.alice.get(`/v1/channel-challenges/${c.id}`, w.h).expect(404);
    // The person confirms only the identity that claimed it.
    const wrong = await w.dave
      .post(
        `/v1/channel-challenges/${c.id}/confirm`,
        { externalUserId: mallory.id, chatId: mallory.id },
        w.h,
      )
      .expect(409);
    expect(wrong.body.code).toBe('channel_identity_mismatch');
    await w.dave.post(`/v1/channel-challenges/${c.id}/confirm`, confirm, w.h).expect(201);
    const again = await w.dave
      .post(`/v1/channel-challenges/${c.id}/confirm`, confirm, w.h)
      .expect(409);
    expect(again.body.code).toBe('channel_challenge_closed');
    const after = await w.deliver(w.message(mallory, c.startCommand)).expect(200);
    expect(after.body.disposition).toBe('challenge_invalid');
  });

  it('an expired challenge can neither be claimed nor confirmed', async () => {
    const c = await w.challenge(w.bob, ['status']);
    await w.q(
      `UPDATE channel_binding_challenges SET expires_at=now() - interval '1 second' WHERE id=$1`,
      [c.id],
    );
    const r = await w.deliver(w.message(mallory, c.startCommand)).expect(200);
    expect(r.body.disposition).toBe('challenge_invalid');
    const fresh = await w.challenge(w.bob, ['status']);
    await w.deliver(w.message(mallory, fresh.startCommand)).expect(200);
    await w.q(
      `UPDATE channel_binding_challenges SET expires_at=now() - interval '1 second' WHERE id=$1`,
      [fresh.id],
    );
    const closed = await w.bob
      .post(
        `/v1/channel-challenges/${fresh.id}/confirm`,
        { externalUserId: mallory.id, chatId: mallory.id },
        w.h,
      )
      .expect(409);
    expect(closed.body.code).toBe('channel_challenge_closed');
  });

  it('only a private chat whose sender is that chat counts (user and chat substitution)', async () => {
    const sends = w.standIn.sends.length;
    // Someone else writing in eve's bound conversation, a group, a bot, a forwarded identity.
    for (const u of [
      w.message(mallory, '/status', { chatId: eve.id }),
      w.message(eve, '/status', { chatId: -100123, chatType: 'group' }),
      w.message(eve, '/status', { isBot: true }),
      w.message(eve, '/status', { chatId: mallory.id }),
    ]) {
      const r = await w.deliver(u).expect(200);
      expect(r.body.disposition).toBe('not_private');
    }
    expect(w.standIn.sends.length).toBe(sends);
  });

  it('a stale or repeated update has no effect', async () => {
    const sends = w.standIn.sends.length;
    const old = await w
      .deliver(w.message(eve, '/status', { date: Math.floor(Date.now() / 1000) - 301 }))
      .expect(200);
    expect(old.body.disposition).toBe('stale');
    const future = await w
      .deliver(w.message(eve, '/status', { date: Math.floor(Date.now() / 1000) + 120 }))
      .expect(200);
    expect(future.body.disposition).toBe('stale');
    const u = w.message(eve, '/status');
    await w.deliver(u).expect(200);
    expect((await w.deliver(u).expect(200)).body.disposition).toBe('duplicate');
    expect(w.standIn.sends.length).toBe(sends + 1);
  });

  it('a command outside the binding scope is refused', async () => {
    const r = await w.deliver(w.message(eve, '/draft Spend money')).expect(200);
    expect(r.body.disposition).toBe('command_not_allowed');
    expect(await w.q('SELECT 1 FROM channel_drafts')).toEqual([]);
  });

  it('a different bot never inherits bound chats', async () => {
    const view = await w.setup(w.alice);
    const r = await w.alice
      .put(
        w.base,
        {
          tokenRef: 'env:TG_STANDIN_OTHER',
          webhookSecretRef: 'env:TG_STANDIN_WEBHOOK',
          expectedVersion: view.bot!.version,
        },
        w.h,
      )
      .expect(409);
    expect(r.body.code).toBe('channel_bot_in_use');
  });
});

describe('Cowork 20 roles, tenants and scopes', () => {
  it('refuses unauthenticated callers', async () => {
    await w.api.anon.get(w.base, w.h).expect(401);
    await w.api.anon.post(`${w.base}/challenges`, {}, w.h).expect(401);
    await w.api.anon
      .post('/v1/channel-handoffs/redeem', { nonce: 'x'.repeat(43) }, w.h)
      .expect(401);
  });

  it('an auditor reads the setup but cannot configure, bind or retry', async () => {
    const view = await w.setup(w.carol);
    expect(view.viewer).toEqual({ canConfigure: false, canBind: false, seesAllBindings: false });
    expect(view.bindings).toEqual([]);
    await w.carol
      .put(w.base, { tokenRef: 'env:X1', webhookSecretRef: 'env:X2', expectedVersion: 1 }, w.h)
      .expect(403);
    await w.carol
      .post(`${w.base}/challenges`, { projectId: w.p.commerceProject, commands: ['status'] }, w.h)
      .expect(403);
    await w.carol.post(`${w.base}/deliveries/retry`, {}, w.h).expect(403);
    await w.dave.post(`${w.base}/deliveries/retry`, {}, w.h).expect(403);
  });

  it('members see only their own bindings; owners see the company’s', async () => {
    const owner = await w.setup(w.alice);
    expect(owner.bindings.some((b) => b.external.userId === eve.id)).toBe(true);
    const bob = await w.setup(w.bob);
    expect(bob.bindings.some((b) => b.external.userId === eve.id)).toBe(false);
    const daveBinding = (await w.setup(w.dave)).bindings.find((b) => b.status === 'active')!;
    await w.bob.get(`/v1/channel-bindings/${daveBinding.id}/deliveries`, w.h).expect(404);
    await w.bob
      .post(`/v1/channel-bindings/${daveBinding.id}/disconnect`, { expectedRevision: 1 }, w.h)
      .expect(404);
  });

  it('a foreign tenant and a mixed company/project scope see nothing', async () => {
    const other = await createTenant(w.bob, `tg-foreign-${Date.now()}`);
    const oh = { 'X-Tenant-Id': other };
    await w.bob.get(w.base, oh).expect(404);
    const daveBinding = (await w.setup(w.dave)).bindings[0]!;
    await w.bob.get(`/v1/channel-bindings/${daveBinding.id}/deliveries`, oh).expect(404);
    const second = (
      await w.alice
        .post(`/v1/tenants/${w.tenant}/companies`, { slug: 'second-co', name: 'Second' }, w.h)
        .expect(201)
    ).body.id as string;
    // A project of the first company named under the second company's bot route.
    await w.alice
      .put(
        `/v1/companies/${second}/channels/telegram`,
        {
          tokenRef: 'env:TG_STANDIN_OTHER',
          webhookSecretRef: 'env:TG_STANDIN_WEBHOOK',
          expectedVersion: 0,
        },
        w.h,
      )
      .expect(200);
    const mixed = await w.alice
      .post(
        `/v1/companies/${second}/channels/telegram/challenges`,
        { projectId: w.p.commerceProject, commands: ['status'] },
        w.h,
      )
      .expect(404);
    expect(mixed.body.code).toBe('not_found');
  });

  it('handoffs: a forwarded code confers nothing and return paths stay local', async () => {
    const h = ChannelHandoff.parse(
      (
        await w.dave
          .post(
            `/v1/companies/${w.p.company}/channels/handoffs`,
            { returnPath: `/t/${w.tenant}` },
            w.h,
          )
          .expect(201)
      ).body,
    );
    await w.alice.post('/v1/channel-handoffs/redeem', { nonce: h.nonce }, w.h).expect(404);
    await w.dave.post('/v1/channel-handoffs/redeem', { nonce: h.nonce }, w.h).expect(200);
    for (const returnPath of [
      'https://evil.example/',
      `/t/${randomUUID()}`,
      `/t/${w.tenant}/../x`,
      `/t/${w.tenant}//evil.example`,
    ])
      await w.dave
        .post(`/v1/companies/${w.p.company}/channels/handoffs`, { returnPath }, w.h)
        .expect(400);
  });
});

describe('Cowork 20 membership loss and disconnect during delivery', () => {
  it('a suspended person’s chat runs nothing and their queued sends are fenced', async () => {
    const binding = (await w.setup(w.dave)).bindings.find((b) => b.status === 'active')!;
    w.standIn.next.push('429');
    await w.deliver(w.message(eve, '/status')).expect(200);
    const sends = w.standIn.sends.length;
    await w.alice
      .post(
        `/v1/tenants/${w.tenant}/members/${w.ids.dave}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await version(w.ids.dave!)}"` },
      )
      .expect(200);
    try {
      const r = await w.deliver(w.message(eve, '/status')).expect(200);
      expect(r.body.disposition).toBe('person_ineligible');
      await new Promise((res) => setTimeout(res, (w.standIn.retryAfter + 0.5) * 1000));
      await w.alice.post(`${w.base}/deliveries/retry`, {}, w.h).expect(200);
      const rows = await w.q<{ state: string; reason: string }>(
        `SELECT state, reason FROM channel_outbound_attempts WHERE binding_id=$1
          ORDER BY created_at DESC LIMIT 2`,
        [binding.id],
      );
      expect(rows.map((x) => x.state)).toEqual(['fenced', 'fenced']);
      expect(rows.every((x) => x.reason === 'person_ineligible')).toBe(true);
      // Nothing more reached the chat: not the queued status, not even the refusal.
      expect(w.standIn.sends.length).toBe(sends);
    } finally {
      await w.alice
        .post(
          `/v1/tenants/${w.tenant}/members/${w.ids.dave}/reinstatement`,
          { reason: 'Back' },
          { 'If-Match': `"${await version(w.ids.dave!)}"` },
        )
        .expect(200);
    }
  });

  it('a send in flight at disconnect keeps its real outcome; stale revisions are refused', async () => {
    const binding = (await w.setup(w.dave)).bindings.find((b) => b.status === 'active')!;
    const [{ bot_id: bot }] = await w.q<{ bot_id: string }>(
      'SELECT bot_id FROM channel_bindings WHERE id=$1',
      [binding.id],
    );
    // A send already handed to the provider when the person disconnects.
    await w.q(
      `INSERT INTO channel_outbound_attempts (tenant_id, company_id, bot_id, binding_id, chat_id, purpose,
          body, state, attempt_count, claimed_at)
       VALUES ($1,$2,$3,$4,$5,'notice','in flight','sending',1,now())`,
      [w.tenant, w.p.company, bot, binding.id, eve.id],
    );
    const stale = await w.dave
      .post(`/v1/channel-bindings/${binding.id}/disconnect`, { expectedRevision: 9 }, w.h)
      .expect(412);
    expect(stale.body.code).toBe('precondition_failed');
    // The owner may disconnect another person's binding.
    const out = ChannelBindingDisconnected.parse(
      (
        await w.alice
          .post(`/v1/channel-bindings/${binding.id}/disconnect`, { expectedRevision: 1 }, w.h)
          .expect(200)
      ).body,
    );
    expect(out.inFlight).toBe(1);
    const [row] = await w.q<{ state: string; in_flight_at_disconnect: boolean }>(
      `SELECT state, in_flight_at_disconnect FROM channel_outbound_attempts WHERE binding_id=$1 AND body='in flight'`,
      [binding.id],
    );
    expect(row).toEqual({ state: 'sending', in_flight_at_disconnect: true });
    // A claimed send is never fenced or re-queued without a provider reason.
    await expect(
      w.q(
        `UPDATE channel_outbound_attempts SET state='fenced' WHERE binding_id=$1 AND state='sending'`,
        [binding.id],
      ),
    ).rejects.toThrow(/outcome is recorded/);
    const again = await w.dave
      .post(`/v1/channel-bindings/${binding.id}/disconnect`, { expectedRevision: 2 }, w.h)
      .expect(409);
    expect(again.body.code).toBe('channel_binding_disconnected');
    const next = await w.deliver(w.message(eve, '/status')).expect(200);
    expect(next.body.disposition).toBe('unbound');
  });
});
