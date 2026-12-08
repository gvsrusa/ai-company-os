import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ChannelBinding,
  ChannelPairingRejected,
  ChannelProviderTest,
  ChannelReturnSourceList,
} from '@aicos/contracts';
import { BOT, telegramWorld, type TelegramWorld } from '../support/telegram.js';
import { PNG, pairingHelpers, sha } from '../support/channel-pairing.js';

/**
 * Cowork 20b (ADR-0232 addendum) against the local Telegram stand-in, real Keycloak principals
 * and PostgreSQL as app_runtime: the pairing queue (approve with a lost response, reject),
 * provider tests per operation, and a reviewed document or image returned to the verified
 * requester's exact chat, with 429, a timeout after upload, unbind, bot replacement and expiry.
 */
let w: TelegramWorld;
let h: ReturnType<typeof pairingHelpers>;
const eve = { id: 8001, username: 'eve_tg' };
const frank = { id: 8002, username: 'frank_tg' };
const mallory = { id: 8003, username: 'mallory_tg' };
let daveBinding: ChannelBinding;
let report = '';
let image = '';
const reportBytes = Buffer.from('Q3 revenue: 120\nQ3 cost: 80\n');

beforeAll(async () => {
  w = await telegramWorld('tg-pair-int');
  h = pairingHelpers(w);
  report = await h.artifact(reportBytes);
  image = await h.artifact(PNG, { type: 'image/png', kind: 'screenshot' });
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Cowork 20b pairing queue', () => {
  it('shows a claimed request to its person and to owners; only the person approves', async () => {
    const c = await w.challenge(w.dave, ['status', 'draft', 'file']);
    await w.deliver(w.message(eve, c.startCommand)).expect(200);
    const mine = (await h.overview(w.dave)).pairings.find((p) => p.id === c.id)!;
    expect(mine).toMatchObject({
      state: 'claimed',
      requester: { isYou: true },
      claimed: { externalUserId: eve.id, chatId: eve.id, display: '@eve_tg' },
      viewer: { canApprove: true, canReject: true },
    });
    const owner = (await h.overview(w.alice)).pairings.find((p) => p.id === c.id)!;
    expect(owner.viewer).toEqual({ canApprove: false, canReject: true });
    expect((await h.overview(w.bob)).pairings.find((p) => p.id === c.id)).toBeUndefined();
    // The owner cannot approve someone else's pairing: it is not theirs to confirm.
    await w.alice
      .post(`/v1/channel-pairings/${c.id}/approve`, { externalUserId: eve.id, chatId: eve.id }, w.h)
      .expect(404);
    const sends = w.standIn.sends.length;
    const first = await w.dave
      .post(`/v1/channel-pairings/${c.id}/approve`, { externalUserId: eve.id, chatId: eve.id }, w.h)
      .expect(201);
    daveBinding = ChannelBinding.parse(first.body);
    expect(daveBinding.commands).toEqual(['status', 'draft', 'file']);
    expect(w.standIn.sends.length).toBe(sends + 1);
    // The approval response was lost: approving again answers the same binding, sends nothing.
    const again = await w.dave
      .post(`/v1/channel-pairings/${c.id}/approve`, { externalUserId: eve.id, chatId: eve.id }, w.h)
      .expect(200);
    expect(ChannelBinding.parse(again.body).id).toBe(daveBinding.id);
    expect(w.standIn.sends.length).toBe(sends + 1);
    const decided = (await h.overview(w.dave)).pairings.find((p) => p.id === c.id)!;
    expect(decided.state).toBe('confirmed');
    expect(decided.decision).toMatchObject({ decision: 'approved', bindingRevision: 1 });
  });

  it('rejects a request from an owner; the code is dead and the person cannot approve it', async () => {
    const c = await w.challenge(w.bob, ['file']);
    await w.deliver(w.message(mallory, c.startCommand)).expect(200);
    const r = ChannelPairingRejected.parse(
      (await w.alice.post(`/v1/channel-pairings/${c.id}/reject`, {}, w.h).expect(200)).body,
    );
    expect(r).toMatchObject({ replayed: false, pairing: { state: 'rejected' } });
    expect(r.pairing.decision).toMatchObject({ decision: 'rejected' });
    const again = ChannelPairingRejected.parse(
      (await w.bob.post(`/v1/channel-pairings/${c.id}/reject`, {}, w.h).expect(200)).body,
    );
    expect(again.replayed).toBe(true);
    const approve = await w.bob
      .post(
        `/v1/channel-pairings/${c.id}/approve`,
        { externalUserId: mallory.id, chatId: mallory.id },
        w.h,
      )
      .expect(409);
    expect(approve.body.code).toBe('channel_challenge_closed');
    const replay = await w.deliver(w.message(mallory, c.startCommand)).expect(200);
    expect(replay.body.disposition).toBe('challenge_invalid');
    // Bob pairs a second chat for the two-user cases below.
    await w.bind(w.bob, frank, ['file']);
  });

  it('records a removal when a binding is disconnected', async () => {
    const extra = { id: 8009, username: 'gone_tg' };
    const b = await w.bind(w.alice, extra, ['status']);
    await w.alice
      .post(`/v1/channel-bindings/${b.id}/disconnect`, { expectedRevision: b.revision }, w.h)
      .expect(200);
    const rows = await w.q<{ decision: string; binding_revision: number }>(
      `SELECT decision, binding_revision FROM channel_pairing_decisions WHERE binding_id=$1
        ORDER BY decided_at`,
      [b.id],
    );
    expect(rows).toEqual([
      { decision: 'approved', binding_revision: 1 },
      { decision: 'removed', binding_revision: 2 },
    ]);
  });
});

describe('Cowork 20b provider tests', () => {
  it('tests credentials, text, document and image separately, each with its own evidence', async () => {
    const cred = await h.credentialTest();
    expect(cred).toMatchObject({
      operation: 'credential',
      outcome: 'passed',
      botUserId: BOT.id,
      current: true,
      binding: null,
    });
    for (const operation of ['text_send', 'document_send', 'image_send'] as const) {
      const t = ChannelProviderTest.parse(
        (
          await w.dave
            .post(`${w.base}/tests`, { operation, bindingId: daveBinding.id }, w.h)
            .expect(201)
        ).body,
      );
      expect(t).toMatchObject({ operation, outcome: 'passed', binding: { chatId: eve.id } });
      expect(t.providerMessageId).toBeGreaterThan(0);
      const sent = w.standIn.sends.at(-1)!;
      expect(sent.chatId).toBe(eve.id);
      expect(sent.method).toBe(
        operation === 'text_send'
          ? 'sendMessage'
          : operation === 'document_send'
            ? 'sendDocument'
            : 'sendPhoto',
      );
    }
    expect(w.standIn.sends.at(-1)!.file?.bytes.subarray(1, 4).toString()).toBe('PNG');
    const o = await h.overview(w.dave);
    expect(o.tests.map((t) => t.operation)).toEqual([
      'credential',
      'text_send',
      'document_send',
      'image_send',
    ]);
    expect(o.viewer.ownBindingId).toBe(daveBinding.id);
  });

  it('records a refused send test without claiming it passed', async () => {
    w.standIn.next.push('403');
    const t = ChannelProviderTest.parse(
      (
        await w.dave
          .post(`${w.base}/tests`, { operation: 'text_send', bindingId: daveBinding.id }, w.h)
          .expect(201)
      ).body,
    );
    expect(t).toMatchObject({
      outcome: 'failed',
      reason: 'recipient_blocked',
      providerStatus: 403,
    });
    expect(t.providerMessageId).toBeNull();
  });
});

describe('Cowork 20b file return', () => {
  it('a /file request is pinned to the binding, sender, chat and update and acknowledged', async () => {
    const r = await h.fileRequest(eve, 'the Q3 report');
    expect(r.disposition).toBe('file_request');
    const ack = w.standIn.sends.at(-1)!;
    expect(ack.chatId).toBe(eve.id);
    expect(ack.text).toContain(`/integrations/channels/returns/${r.id}`);
    const req = await h.request(w.dave, r.id!);
    expect(req).toMatchObject({
      state: 'pending',
      version: 1,
      note: 'the Q3 report',
      requester: { person: { isYou: true }, external: { userId: eve.id, chatId: eve.id } },
      binding: { id: daveBinding.id, revision: 1, status: 'active' },
      selection: null,
      delivery: null,
      viewer: { canReview: true },
    });
    expect((await h.request(w.alice, r.id!)).viewer.canReview).toBe(true);
  });

  it('lists only files both reviewer and requester may share, and previews the exact destination', async () => {
    const exported = await h.artifact(Buffer.from('a,b\n'), {
      kind: 'data_export',
      type: 'text/csv; charset=utf-8',
    });
    const html = await h.artifact(Buffer.from('<p>x</p>'), { type: 'text/html; charset=utf-8' });
    const { id } = await h.fileRequest(eve, 'anything');
    const list = ChannelReturnSourceList.parse(
      (await w.dave.get(`/v1/channel-return-requests/${id}/sources`, w.h).expect(200)).body,
    );
    const ids = list.items.map((s) => s.artifactId);
    expect(ids).toEqual(expect.arrayContaining([report, image]));
    expect(ids).not.toContain(exported);
    expect(ids).not.toContain(html);
    const p = await h.preview(w.dave, id!, report);
    expect(p).toMatchObject({
      ready: true,
      blockers: [],
      source: {
        artifactId: report,
        sha256: sha(reportBytes),
        mime: 'text/plain; charset=utf-8',
        sizeBytes: reportBytes.length,
        fileKind: 'document',
      },
      destination: {
        provider: 'telegram',
        botUsername: BOT.username,
        botUserId: BOT.id,
        chatId: eve.id,
        externalUserId: eve.id,
        bindingId: daveBinding.id,
        bindingRevision: 1,
      },
      providerTest: { operation: 'credential', outcome: 'passed' },
    });
    expect(p.consequence).toMatch(/keeps its own copy/);
    await w.dave
      .post(`/v1/channel-return-requests/${id}/reject`, { expectedVersion: 1 }, w.h)
      .expect(200);
  });

  it('delivers the reviewed document to the exact chat with the provider receipt; a lost response replays', async () => {
    const { id } = await h.fileRequest(eve, 'Q3');
    const before = w.standIn.sends.length;
    const done = (await h.confirm(w.dave, id!, report)) as { request: { delivery: unknown } };
    const r = await h.request(w.dave, id!);
    expect(r.state).toBe('selected');
    expect(r.note).toBeNull();
    expect(r.delivery).toMatchObject({ state: 'delivered', attemptCount: 1, providerStatus: 200 });
    expect(r.delivery!.providerMessageId).toBeGreaterThan(0);
    expect(done.request.delivery).toMatchObject({ state: 'delivered' });
    expect(w.standIn.sends.length).toBe(before + 1);
    const sent = w.standIn.sends.at(-1)!;
    expect(sent).toMatchObject({ method: 'sendDocument', chatId: eve.id, answered: 'ok' });
    expect(sent.file?.bytes.equals(reportBytes)).toBe(true);
    expect(sent.file?.type).toBe('text/plain; charset=utf-8');
    // The confirmation response was lost: the same confirmation replays, nothing is sent again.
    const replay = await w.dave
      .post(
        `/v1/channel-return-requests/${id}/confirm`,
        { artifactId: report, sha256: sha(reportBytes), bindingRevision: 1, expectedVersion: 1 },
        w.h,
      )
      .expect(200);
    expect(replay.body.replayed).toBe(true);
    // A different file under the same request is refused.
    const other = await w.dave
      .post(
        `/v1/channel-return-requests/${id}/confirm`,
        { artifactId: image, sha256: sha(PNG), bindingRevision: 1, expectedVersion: 2 },
        w.h,
      )
      .expect(409);
    expect(other.body.code).toBe('channel_return_closed');
    expect(w.standIn.sends.length).toBe(before + 1);
  });

  it('returns an image as a photo, approved by an owner, to the requester of a second chat', async () => {
    const { id } = await h.fileRequest(frank, 'the chart');
    await h.confirm(w.alice, id!, image);
    const sent = w.standIn.sends.at(-1)!;
    expect(sent).toMatchObject({ method: 'sendPhoto', chatId: frank.id });
    expect(sent.file?.bytes.equals(PNG)).toBe(true);
    expect((await h.request(w.bob, id!)).delivery?.state).toBe('delivered');
    // Neither requester sees the other's request.
    await w.dave.get(`/v1/channel-return-requests/${id}`, w.h).expect(404);
  });

  it('honours a 429 back-off, then delivers once', async () => {
    const { id } = await h.fileRequest(eve, 'again');
    w.standIn.next.push('429');
    await h.confirm(w.dave, id!, report);
    let r = await h.request(w.dave, id!);
    expect(r.delivery).toMatchObject({
      state: 'queued',
      reason: 'rate_limited',
      providerStatus: 429,
    });
    const sends = w.standIn.sends.length;
    expect((await h.retry()).heldBecause).toBe('rate_limited');
    expect(w.standIn.sends.length).toBe(sends);
    await h.clearBackoff();
    await h.retry();
    r = await h.request(w.dave, id!);
    expect(r.delivery).toMatchObject({ state: 'delivered', attemptCount: 2 });
  });

  it('a timeout after upload stays unknown and is never resent', async () => {
    const { id } = await h.fileRequest(eve, 'timeout');
    w.standIn.next.push('drop');
    await h.confirm(w.dave, id!, report);
    const r = await h.request(w.dave, id!);
    expect(r.delivery).toMatchObject({ state: 'unknown', reason: 'ambiguous_delivery' });
    const sends = w.standIn.sends.length;
    await h.retry();
    expect(w.standIn.sends.length).toBe(sends);
    expect((await h.request(w.dave, id!)).delivery?.state).toBe('unknown');
  });

  it('reconciles a send interrupted mid-flight to unknown instead of resending', async () => {
    const { id } = await h.fileRequest(eve, 'interrupted');
    w.standIn.next.push('429');
    await h.confirm(w.dave, id!, report);
    await w.q(
      `UPDATE channel_return_attempts SET state='sending', claimed_at=now() - interval '10 minutes'
        WHERE request_id=$1`,
      [id],
    );
    await h.clearBackoff();
    const sends = w.standIn.sends.length;
    await h.retry();
    expect((await h.request(w.dave, id!)).delivery).toMatchObject({
      state: 'unknown',
      reason: 'interrupted',
    });
    expect(w.standIn.sends.length).toBe(sends);
  });

  it('an expired request cannot be confirmed', async () => {
    const { id } = await h.fileRequest(eve, 'late');
    await h.asOperator(
      `UPDATE channel_return_requests SET expires_at=now() - interval '1 second' WHERE id='${id}'`,
    );
    const p = await h.preview(w.dave, id!, report);
    expect(p.blockers).toContain('request_expired');
    expect(p.request.state).toBe('expired');
    const r = await w.dave
      .post(
        `/v1/channel-return-requests/${id}/confirm`,
        { artifactId: report, sha256: sha(reportBytes), bindingRevision: 1, expectedVersion: 1 },
        w.h,
      )
      .expect(409);
    expect(r.body.code).toBe('channel_return_closed');
  });

  it('an expired credential test blocks confirmation until it is run again', async () => {
    const { id } = await h.fileRequest(eve, 'needs a fresh test');
    await h.asOperator(
      `UPDATE channel_provider_tests SET expires_at=observed_at + interval '1 millisecond'
        WHERE operation='credential'`,
    );
    const p = await h.preview(w.dave, id!, report);
    expect(p.blockers).toEqual(['provider_test_required']);
    const r = await w.dave
      .post(
        `/v1/channel-return-requests/${id}/confirm`,
        { artifactId: report, sha256: sha(reportBytes), bindingRevision: 1, expectedVersion: 1 },
        w.h,
      )
      .expect(409);
    expect(r.body.code).toBe('channel_provider_test_required');
    await h.credentialTest();
    await h.confirm(w.dave, id!, report);
    expect((await h.request(w.dave, id!)).delivery?.state).toBe('delivered');
  });

  it('a bot credential replacement fences a queued return', async () => {
    const { id } = await h.fileRequest(eve, 'bot change');
    w.standIn.next.push('429');
    await h.confirm(w.dave, id!, report);
    const bot = (await w.setup(w.alice)).bot!;
    await w.alice
      .put(
        w.base,
        {
          tokenRef: 'env:TG_STANDIN_TOKEN',
          webhookSecretRef: 'env:TG_STANDIN_WEBHOOK',
          expectedVersion: bot.version,
        },
        w.h,
      )
      .expect(200);
    expect((await h.request(w.dave, id!)).delivery).toMatchObject({
      state: 'fenced',
      reason: 'bot_replaced',
    });
    await h.clearBackoff();
    await h.credentialTest();
  });

  it('unbinding while a return is queued fences it; nothing reaches the chat', async () => {
    const { id } = await h.fileRequest(eve, 'unbind');
    w.standIn.next.push('429');
    await h.confirm(w.dave, id!, report);
    const sends = w.standIn.sends.length;
    const b = (await w.setup(w.dave)).bindings.find((x) => x.id === daveBinding.id)!;
    await w.dave
      .post(`/v1/channel-bindings/${b.id}/disconnect`, { expectedRevision: b.revision }, w.h)
      .expect(200);
    expect((await h.request(w.dave, id!)).delivery).toMatchObject({
      state: 'fenced',
      reason: 'binding_disconnected',
    });
    await h.clearBackoff();
    await h.retry();
    expect(w.standIn.sends.length).toBe(sends);
  });
});
