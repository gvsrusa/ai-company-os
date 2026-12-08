import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChannelAdapterChallengeCreated, ChannelProviderBinding } from '@aicos/contracts';
import { adapterWorld, claimSlack, type AdapterWorld } from '../support/channel-adapters.js';

/**
 * Slice 21 follow-up (ADR-0241 amendment, ADR-0232) against real Keycloak principals and
 * PostgreSQL as app_runtime: a Slack direct message claims a code through the migrated 0244
 * endpoint resolver, its person reviews it, and approving exactly that review binds the
 * conversation, confirms the challenge and writes one approval receipt in one transaction. Replay,
 * the confirm/approve race, rejection and disconnect keep the Telegram semantics; nothing is sent
 * to the provider.
 */
let w: AdapterWorld;
const approve = (id: string) => `/v1/channel-pairings/${id}/approve`;
const confirm = (id: string) => `/v1/channel-challenges/${id}/confirm`;
const receipts = (challenge: string) =>
  w.q<{ decision: string; actor: string | null; conv: string | null; revision: number | null }>(
    `SELECT d.decision, a.external_id AS actor, v.external_id AS conv, d.binding_revision AS revision
       FROM channel_pairing_decisions d
       LEFT JOIN channel_external_ids a ON a.id=d.actor_ref_id
       LEFT JOIN channel_external_ids v ON v.id=d.conversation_ref_id
      WHERE d.challenge_id=$1 ORDER BY d.decided_at, d.binding_revision`,
    [challenge],
  );

beforeAll(async () => {
  w = await adapterWorld('prov-pair-int');
  await w.connect('slack');
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Slice 21 follow-up: approving a reviewed Slack claim', () => {
  let bindingId = '';
  let challengeId = '';

  it('shows the claim for review and binds exactly it on approval', async () => {
    const { code, review } = await claimSlack(w, w.dave, { user: 'U0DAVE', channel: 'D0DAVE' });
    challengeId = code.id;
    expect(review).toMatchObject({
      provider: 'slack',
      state: 'claimed',
      requester: { isYou: true },
      claimed: { actorId: 'U0DAVE', conversationId: 'D0DAVE' },
      binding: null,
      receipts: [],
      viewer: { canApprove: true, canReject: true },
    });
    expect(review.approval).toEqual({
      provider: 'slack',
      accountId: review.account.id,
      accountVersion: review.account.version,
      actorRef: review.claimed!.actorRef,
      conversationRef: review.claimed!.conversationRef,
      projectId: w.p.commerceProject,
      commands: ['status'],
      expiresAt: review.expiresAt,
    });
    // The owner sees the request but cannot approve another person's claim.
    const owner = (await w.overview(w.alice, 'slack')).pairings.find((p) => p.id === code.id);
    expect(owner).toMatchObject({ approval: null, viewer: { canApprove: false, canReject: true } });

    const res = await w.dave.post(approve(code.id), review.approval, w.h).expect(201);
    const b = ChannelProviderBinding.parse(res.body);
    bindingId = b.id;
    expect(b).toMatchObject({
      provider: 'slack',
      accountId: review.account.id,
      projectId: w.p.commerceProject,
      status: 'active',
      revision: 1,
      commands: ['status'],
      external: {
        actorRef: review.claimed!.actorRef,
        conversationRef: review.claimed!.conversationRef,
        actorId: 'U0DAVE',
        conversationId: 'D0DAVE',
      },
      viewer: { isPerson: true, canDisconnect: true },
    });
    const [row] = await w.q<{ state: string; bound: number }>(
      `SELECT c.state, (SELECT count(*)::int FROM channel_bindings b WHERE b.challenge_id=c.id) AS bound
         FROM channel_binding_challenges c WHERE c.id=$1`,
      [code.id],
    );
    expect(row).toEqual({ state: 'confirmed', bound: 1 });
    expect(await receipts(code.id)).toEqual([
      { decision: 'approved', actor: 'U0DAVE', conv: 'D0DAVE', revision: 1 },
    ]);
    // Nothing was sent to the provider and no delivery was queued.
    expect(w.standIn.sends).toEqual([]);
    expect(
      await w.q(`SELECT 1 FROM channel_outbound_attempts WHERE binding_id=$1`, [bindingId]),
    ).toEqual([]);
    // The adapter page lists the connection and the decided request.
    const after = await w.overview(w.dave, 'slack');
    expect(after.bindings.map((x) => x.id)).toEqual([bindingId]);
    expect(after.pairings.find((p) => p.id === code.id)).toMatchObject({
      state: 'confirmed',
      approval: null,
      binding: { id: bindingId, status: 'active', revision: 1 },
      receipts: [{ decision: 'approved', bindingId, bindingRevision: 1 }],
    });
  });

  it('answers an identical approval again with the same binding; confirm refuses a repeat', async () => {
    const review = (await w.dave.get(`/v1/channel-challenges/${challengeId}`, w.h).expect(200))
      .body as {
      claimed: { actorRef: string; conversationRef: string };
      account: { id: string; version: number };
      expiresAt: string;
    };
    const body = {
      provider: 'slack',
      accountId: review.account.id,
      accountVersion: review.account.version,
      actorRef: review.claimed.actorRef,
      conversationRef: review.claimed.conversationRef,
      projectId: w.p.commerceProject,
      commands: ['status'],
      expiresAt: review.expiresAt,
    };
    const again = await w.dave.post(approve(challengeId), body, w.h).expect(200);
    expect(again.body.id).toBe(bindingId);
    const closed = await w.dave.post(confirm(challengeId), body, w.h).expect(409);
    expect(closed.body.code).toBe('channel_challenge_closed');
    expect(await receipts(challengeId)).toHaveLength(1);
  });

  it('fences queued work and records removal on disconnect; a replay does not reactivate', async () => {
    const [ref] = await w.q<{ conv: string; account: string; company: string; tenant: string }>(
      `SELECT conversation_ref_id::text AS conv, account_id::text AS account,
              company_id::text AS company, tenant_id::text AS tenant
         FROM channel_bindings WHERE id=$1`,
      [bindingId],
    );
    await w.q(
      `INSERT INTO channel_outbound_attempts (tenant_id, company_id, account_id, binding_id,
         conversation_ref_id, purpose, body)
       VALUES ($1,$2,$3,$4,$5,'status','queued for the test')`,
      [ref!.tenant, ref!.company, ref!.account, bindingId, ref!.conv],
    );
    const res = await w.dave
      .post(`/v1/channel-bindings/${bindingId}/disconnect`, { expectedRevision: 1 }, w.h)
      .expect(200);
    expect(res.body).toMatchObject({ fenced: 1, binding: { status: 'disconnected', revision: 2 } });
    const [attempt] = await w.q<{ state: string; body: string | null }>(
      `SELECT state, body FROM channel_outbound_attempts WHERE binding_id=$1`,
      [bindingId],
    );
    expect(attempt).toEqual({ state: 'fenced', body: null });
    expect(await receipts(challengeId)).toEqual([
      { decision: 'approved', actor: 'U0DAVE', conv: 'D0DAVE', revision: 1 },
      { decision: 'removed', actor: 'U0DAVE', conv: 'D0DAVE', revision: 2 },
    ]);
    const review = (await w.dave.get(`/v1/channel-challenges/${challengeId}`, w.h).expect(200))
      .body as {
      claimed: { actorRef: string; conversationRef: string };
      account: { id: string; version: number };
      expiresAt: string;
    };
    const replay = await w.dave
      .post(
        approve(challengeId),
        {
          provider: 'slack',
          accountId: review.account.id,
          accountVersion: review.account.version,
          actorRef: review.claimed.actorRef,
          conversationRef: review.claimed.conversationRef,
          projectId: w.p.commerceProject,
          commands: ['status'],
          expiresAt: review.expiresAt,
        },
        w.h,
      )
      .expect(200);
    expect(replay.body).toMatchObject({ id: bindingId, status: 'disconnected' });
    const [b] = await w.q<{ status: string }>(`SELECT status FROM channel_bindings WHERE id=$1`, [
      bindingId,
    ]);
    expect(b!.status).toBe('disconnected');
    expect(await receipts(challengeId)).toHaveLength(2);
  });

  it('binds once when the confirm and approve routes race', async () => {
    const { code, review } = await claimSlack(w, w.bob, { user: 'U0BOB', channel: 'D0BOB' });
    const [x, y] = await Promise.all([
      w.bob.post(confirm(code.id), review.approval, w.h),
      w.bob.post(approve(code.id), review.approval, w.h),
    ]);
    // Whichever commits first binds (201); the other sees it: approve replays (200), confirm
    // refuses a repeat (409).
    const statuses = [x.status, y.status];
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(statuses.every((s) => [200, 201, 409].includes(s))).toBe(true);
    const rows = await w.q(`SELECT id FROM channel_bindings WHERE challenge_id=$1`, [code.id]);
    expect(rows).toHaveLength(1);
    expect(await receipts(code.id)).toHaveLength(1);
  });
});

describe('Slice 21 follow-up: rejecting a Slack pairing request', () => {
  it('rejects a claimed request with a receipt naming the claim; approving it then is refused', async () => {
    const { code, review } = await claimSlack(w, w.dave, { user: 'U0DAVE2', channel: 'D0DAVE2' });
    const res = await w.alice.post(`/v1/channel-pairings/${code.id}/reject`, {}, w.h).expect(200);
    expect(res.body).toMatchObject({
      replayed: false,
      pairing: { id: code.id, state: 'rejected' },
    });
    expect(await receipts(code.id)).toEqual([
      { decision: 'rejected', actor: 'U0DAVE2', conv: 'D0DAVE2', revision: null },
    ]);
    const again = await w.dave.post(`/v1/channel-pairings/${code.id}/reject`, {}, w.h).expect(200);
    expect(again.body.replayed).toBe(true);
    const closed = await w.dave.post(approve(code.id), review.approval, w.h).expect(409);
    expect(closed.body.code).toBe('channel_challenge_closed');
    expect(await w.q(`SELECT 1 FROM channel_bindings WHERE challenge_id=$1`, [code.id])).toEqual(
      [],
    );
  });

  it('rejects a request no conversation has claimed yet, with an identity-free receipt', async () => {
    const code = ChannelAdapterChallengeCreated.parse(
      (
        await w.dave
          .post(
            `${w.base('slack')}/challenges`,
            { projectId: w.p.commerceProject, commands: ['status', 'draft'] },
            w.h,
          )
          .expect(201)
      ).body,
    );
    const res = await w.dave.post(`/v1/channel-pairings/${code.id}/reject`, {}, w.h).expect(200);
    expect(res.body.pairing).toMatchObject({ state: 'rejected', claimed: null, approval: null });
    expect(await receipts(code.id)).toEqual([
      { decision: 'rejected', actor: null, conv: null, revision: null },
    ]);
  });
});
