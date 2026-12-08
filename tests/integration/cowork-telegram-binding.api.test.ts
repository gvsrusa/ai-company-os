import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ChannelBindingDisconnected,
  ChannelChallenge,
  ChannelDeliveryList,
  ChannelDeliveryPass,
  ChannelDraft,
  ChannelHandoff,
  ChannelHandoffRedeemed,
} from '@aicos/contracts';
import { APP_BASE, BOT, telegramWorld, type TelegramWorld } from '../support/telegram.js';

/**
 * Cowork 20 (ADR-0232) end to end against the local Telegram stand-in, real Keycloak principals
 * and PostgreSQL as app_runtime: bind in web, receive verified text, request authorized status,
 * prepare a draft and follow its authenticated record link; durable delivery with 429 backoff,
 * ambiguous outcomes and disconnect fencing; the separate web sign-in handoff.
 */
let w: TelegramWorld;
const ann = { id: 5001, username: 'ann_tg' };
const lastSend = () => w.standIn.sends.at(-1)!;
const retry = async () =>
  ChannelDeliveryPass.parse(
    (await w.alice.post(`${w.base}/deliveries/retry`, {}, w.h).expect(200)).body,
  );

beforeAll(async () => {
  w = await telegramWorld('tg-int');
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Cowork 20 Telegram binding: setup', () => {
  it('verifies the bot identity through the adapter and hides references from members', async () => {
    const owner = await w.setup(w.alice);
    expect(owner.adapter).toEqual({
      provider: 'telegram',
      qualification: 'not_yet_qualified',
      available: true,
    });
    expect(owner.bot).toMatchObject({
      status: 'verified',
      username: BOT.username,
      botUserId: BOT.id,
      tokenRef: 'env:TG_STANDIN_TOKEN',
    });
    expect(owner.bot?.webhookPath).toMatch(/^\/webhooks\/telegram\/[0-9a-f-]{36}$/);
    const member = await w.setup(w.dave);
    expect(member.bot).toMatchObject({ status: 'verified', tokenRef: null, webhookPath: null });
    expect(member.viewer).toEqual({ canConfigure: false, canBind: true, seesAllBindings: false });
  });

  it('refuses a stale bot version', async () => {
    const r = await w.alice
      .put(
        w.base,
        {
          tokenRef: 'env:TG_STANDIN_TOKEN',
          webhookSecretRef: 'env:TG_STANDIN_WEBHOOK',
          expectedVersion: 0,
        },
        w.h,
      )
      .expect(412);
    expect(r.body.code).toBe('precondition_failed');
  });
});

describe('Cowork 20 Telegram binding: bind, status, draft', () => {
  let bindingId = '';

  it('binds a chat only after the person confirms the identity that claimed the code', async () => {
    const c = await w.challenge(w.dave);
    expect(c.state).toBe('pending');
    expect(c.deepLink).toBe(`https://t.me/${BOT.username}?start=${c.code}`);
    const stored = await w.q<{ code_hash: string }>(
      'SELECT code_hash FROM channel_binding_challenges WHERE id=$1',
      [c.id],
    );
    expect(stored[0]!.code_hash).not.toContain(c.code);

    const claim = await w.deliver(w.message(ann, c.startCommand)).expect(200);
    expect(claim.body.disposition).toBe('challenge_claimed');
    expect(lastSend()).toMatchObject({ chatId: ann.id, answered: 'ok' });
    expect(lastSend().text).toContain('confirm this chat');
    // Claimed, not bound: the web shows the identity to confirm.
    const read = ChannelChallenge.parse(
      (await w.dave.get(`/v1/channel-challenges/${c.id}`, w.h).expect(200)).body,
    );
    expect(read.state).toBe('claimed');
    expect(read.claimed).toMatchObject({
      externalUserId: ann.id,
      chatId: ann.id,
      display: '@ann_tg',
    });
    expect((await w.setup(w.dave)).bindings).toEqual([]);

    const bound = await w.dave
      .post(
        `/v1/channel-challenges/${c.id}/confirm`,
        { externalUserId: ann.id, chatId: ann.id },
        w.h,
      )
      .expect(201);
    expect(bound.body).toMatchObject({
      status: 'active',
      revision: 1,
      projectId: w.p.commerceProject,
      commands: ['status', 'draft'],
      external: { userId: ann.id, chatId: ann.id, display: '@ann_tg' },
      viewer: { isPerson: true, canDisconnect: true },
    });
    bindingId = bound.body.id as string;
    expect(lastSend().text).toContain('now connected');
  });

  it('answers /status with what the person may read and an authenticated record link', async () => {
    const sends = w.standIn.sends.length;
    const r = await w.deliver(w.message(ann, '/status')).expect(200);
    expect(r.body.disposition).toBe('status');
    expect(w.standIn.sends.length).toBe(sends + 1);
    expect(lastSend().text).toContain('Commerce: 0 open task(s)');
    expect(lastSend().text).toContain(`${APP_BASE}/t/${w.tenant}/p/${w.p.commerceProject}`);
  });

  it('prepares an editable draft and links to it; only its person can open it', async () => {
    const r = await w.deliver(w.message(ann, '/draft Ship the pricing page')).expect(200);
    expect(r.body.disposition).toBe('draft');
    const link = /\/integrations\/channels\/drafts\/([0-9a-f-]{36})/.exec(lastSend().text);
    expect(link).not.toBeNull();
    const draft = ChannelDraft.parse(
      (await w.dave.get(`/v1/channel-drafts/${link![1]}`, w.h).expect(200)).body,
    );
    expect(draft).toMatchObject({
      intent: 'Ship the pricing page',
      projectId: w.p.commerceProject,
      binding: { id: bindingId, status: 'active' },
      viewer: { canCompose: true },
    });
    // Nothing was planned, launched or charged.
    const plans = await w.q<{ n: string }>('SELECT count(*)::text AS n FROM plan_drafts');
    expect(plans[0]!.n).toBe('0');
    // A forwarded link confers nothing.
    await w.alice.get(`/v1/channel-drafts/${link![1]}`, w.h).expect(404);
    await w.api.anon.get(`/v1/channel-drafts/${link![1]}`, w.h).expect(401);
  });

  it('records each provider update once, and ignores stale messages', async () => {
    const u = w.message(ann, '/status');
    await w.deliver(u).expect(200);
    const sends = w.standIn.sends.length;
    const again = await w.deliver(u).expect(200);
    expect(again.body.disposition).toBe('duplicate');
    const stale = await w
      .deliver(w.message(ann, '/status', { date: Math.floor(Date.now() / 1000) - 600 }))
      .expect(200);
    expect(stale.body.disposition).toBe('stale');
    expect(w.standIn.sends.length).toBe(sends);
  });

  it('lists sanitized delivery receipts; only provider-confirmed sends are delivered', async () => {
    const list = ChannelDeliveryList.parse(
      (await w.dave.get(`/v1/channel-bindings/${bindingId}/deliveries`, w.h).expect(200)).body,
    );
    expect(list.items.length).toBeGreaterThanOrEqual(3);
    for (const a of list.items) {
      expect(a.state).toBe('delivered');
      expect(a.providerMessageId).toBeGreaterThan(0);
      expect(a).not.toHaveProperty('body');
    }
    const bodies = await w.q<{ n: string }>(
      'SELECT count(*)::text AS n FROM channel_outbound_attempts WHERE body IS NOT NULL',
    );
    expect(bodies[0]!.n).toBe('0');
  });

  it('honors provider backoff, and never resends an ambiguous delivery', async () => {
    w.standIn.next.push('429');
    await w.deliver(w.message(ann, '/status')).expect(200);
    const [queued] = await w.q<{ state: string; reason: string }>(
      `SELECT state, reason FROM channel_outbound_attempts WHERE binding_id=$1 ORDER BY created_at DESC LIMIT 1`,
      [bindingId],
    );
    expect(queued).toEqual({ state: 'queued', reason: 'rate_limited' });
    const sends = w.standIn.sends.length;
    expect((await retry()).heldBecause).toBe('rate_limited');
    expect(w.standIn.sends.length).toBe(sends);
    await new Promise((r) => setTimeout(r, (w.standIn.retryAfter + 0.5) * 1000));
    expect((await retry()).delivered).toBe(1);

    w.standIn.next.push('drop');
    await w.deliver(w.message(ann, '/status')).expect(200);
    const [ambiguous] = await w.q<{ state: string; reason: string; body: string | null }>(
      `SELECT state, reason, body FROM channel_outbound_attempts WHERE binding_id=$1 ORDER BY created_at DESC LIMIT 1`,
      [bindingId],
    );
    expect(ambiguous).toEqual({ state: 'unknown', reason: 'ambiguous_delivery', body: null });
    const after = w.standIn.sends.length;
    await retry();
    expect(w.standIn.sends.length).toBe(after);

    w.standIn.next.push('403');
    await w.deliver(w.message(ann, '/status')).expect(200);
    const [rejected] = await w.q<{ state: string; reason: string }>(
      `SELECT state, reason FROM channel_outbound_attempts WHERE binding_id=$1 ORDER BY created_at DESC LIMIT 1`,
      [bindingId],
    );
    expect(rejected).toEqual({ state: 'rejected', reason: 'recipient_blocked' });
  });

  it('disconnect fences queued sends and the next command', async () => {
    w.standIn.next.push('429');
    await w.deliver(w.message(ann, '/status')).expect(200);
    const out = ChannelBindingDisconnected.parse(
      (
        await w.dave
          .post(`/v1/channel-bindings/${bindingId}/disconnect`, { expectedRevision: 1 }, w.h)
          .expect(200)
      ).body,
    );
    expect(out.binding).toMatchObject({ status: 'disconnected', revision: 2 });
    expect(out.fenced).toBe(1);
    expect(out.remainWithProvider).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, (w.standIn.retryAfter + 0.5) * 1000));
    const sends = w.standIn.sends.length;
    await retry();
    expect(w.standIn.sends.length).toBe(sends);
    const next = await w.deliver(w.message(ann, '/status')).expect(200);
    expect(next.body.disposition).toBe('unbound');
    expect(lastSend().text).not.toContain('Commerce');
    // The draft stays the person's own record.
    expect((await w.setup(w.dave)).bindings[0]).toMatchObject({ status: 'disconnected' });
  });
});

describe('Cowork 20 web sign-in handoff', () => {
  it('redeems once for the same person and returns the approved local path', async () => {
    const returnPath = `/t/${w.tenant}/c/${w.p.company}/integrations/channels`;
    const handoff = ChannelHandoff.parse(
      (
        await w.dave
          .post(`/v1/companies/${w.p.company}/channels/handoffs`, { returnPath }, w.h)
          .expect(201)
      ).body,
    );
    expect(handoff.path).toBe(`/t/${w.tenant}/handoff/${handoff.nonce}`);
    const r = ChannelHandoffRedeemed.parse(
      (await w.dave.post('/v1/channel-handoffs/redeem', { nonce: handoff.nonce }, w.h).expect(200))
        .body,
    );
    expect(r.returnPath).toBe(returnPath);
    // One use: the code is gone once redeemed.
    await w.dave.post('/v1/channel-handoffs/redeem', { nonce: handoff.nonce }, w.h).expect(404);
  });

  it('an expired code says so to its person', async () => {
    const handoff = ChannelHandoff.parse(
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
    await w.q(
      `UPDATE channel_web_handoffs SET expires_at=now() - interval '1 second' WHERE id=$1`,
      [handoff.id],
    );
    const r = await w.dave
      .post('/v1/channel-handoffs/redeem', { nonce: handoff.nonce }, w.h)
      .expect(409);
    expect(r.body.code).toBe('channel_handoff_expired');
  });

  it('a refresh invalidates the previous code', async () => {
    const returnPath = `/t/${w.tenant}`;
    const make = async () =>
      ChannelHandoff.parse(
        (
          await w.dave
            .post(`/v1/companies/${w.p.company}/channels/handoffs`, { returnPath }, w.h)
            .expect(201)
        ).body,
      );
    const first = await make();
    const second = await make();
    await w.dave.post('/v1/channel-handoffs/redeem', { nonce: first.nonce }, w.h).expect(404);
    await w.dave.post('/v1/channel-handoffs/redeem', { nonce: second.nonce }, w.h).expect(200);
  });
});
