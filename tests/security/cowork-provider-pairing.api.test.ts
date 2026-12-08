import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ChannelAdapterChallengeCreated,
  ChannelProviderPairing,
  type ChannelProviderApproval,
} from '@aicos/contracts';
import {
  REFS,
  adapterWorld,
  claimSlack,
  slackHeaders,
  slackMessage,
  type AdapterWorld,
} from '../support/channel-adapters.js';
import type { ApiClient } from '../support/api.js';
import { createTenant } from '../support/api.js';

/**
 * Slice 21 follow-up negatives: only the person who started a pairing request can approve it, and
 * only with exactly the reviewed tuple (provider, account and its version, actor and conversation
 * references, project, commands, expiry). Other people, roles and tenants, swapped or foreign
 * references, a rotated or unverified account, an expired request, a suspended member, extra keys
 * and a forged callback bind nothing; a refused approval leaves no partial row.
 */
let w: AdapterWorld;
const approve = (id: string) => `/v1/channel-pairings/${id}/approve`;
const mismatch = 'channel_identity_mismatch';
const state = async (challenge: string) =>
  (
    await w.q<{ state: string; bindings: number; receipts: number }>(
      `SELECT c.state,
              (SELECT count(*)::int FROM channel_bindings b WHERE b.challenge_id=c.id) AS bindings,
              (SELECT count(*)::int FROM channel_pairing_decisions d WHERE d.challenge_id=c.id) AS receipts
         FROM channel_binding_challenges c WHERE c.id=$1`,
      [challenge],
    )
  )[0];
const review = async (who: ApiClient, id: string) =>
  ChannelProviderPairing.parse(
    (await who.get(`/v1/channel-challenges/${id}`, w.h).expect(200)).body,
  );
const unbind = async (who: ApiClient, binding: string) => {
  await who
    .post(`/v1/channel-bindings/${binding}/disconnect`, { expectedRevision: 1 }, w.h)
    .expect(200);
};

beforeAll(async () => {
  w = await adapterWorld('prov-pair-sec');
  await w.connect('slack');
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Slice 21 follow-up: who may approve', () => {
  it('refuses owners and members other than the requester, auditors and other tenants', async () => {
    const { code, review: r } = await claimSlack(w, w.dave, { user: 'U0S1', channel: 'D0S1' });
    const body = r.approval!;
    // Another person's claim is not disclosed, not even to the owner.
    await w.alice.post(approve(code.id), body, w.h).expect(404);
    await w.alice.post(`/v1/channel-challenges/${code.id}/confirm`, body, w.h).expect(404);
    await w.bob.post(approve(code.id), body, w.h).expect(404);
    await w.carol.post(approve(code.id), body, w.h).expect(403);
    const other = await createTenant(w.bob, 'prov-pair-other');
    await w.bob.post(approve(code.id), body, { 'X-Tenant-Id': other }).expect(404);
    await w.bob.get(`/v1/channel-challenges/${code.id}`, { 'X-Tenant-Id': other }).expect(404);
    expect(await state(code.id)).toEqual({ state: 'claimed', bindings: 0, receipts: 0 });
    // The requester still can.
    const ok = await w.dave.post(approve(code.id), body, w.h).expect(201);
    await unbind(w.dave, ok.body.id as string);
  });
});

describe('Slice 21 follow-up: exactly the reviewed claim', () => {
  it('refuses any difference from the review and leaves the claim open', async () => {
    const { code, review: r } = await claimSlack(w, w.dave, { user: 'U0S2', channel: 'D0S2' });
    const body = r.approval!;
    // The same opaque ID recorded under another provider account of the company.
    await w.connect('discord');
    const [discord] = await w.q<{ id: string; tenant_id: string; company_id: string }>(
      `SELECT id::text, tenant_id::text, company_id::text FROM channel_accounts
        WHERE provider='discord' AND company_id=$1`,
      [w.p.company],
    );
    const [foreign] = await w.q<{ id: string }>(
      `INSERT INTO channel_external_ids (tenant_id, company_id, account_id, kind, external_id)
       VALUES ($1,$2,$3,'actor','U0S2') RETURNING id::text`,
      [discord!.tenant_id, discord!.company_id, discord!.id],
    );
    const later = new Date(Date.parse(body.expiresAt) + 1000).toISOString();
    const variants: [string, Record<string, unknown>][] = [
      [
        'swapped kinds',
        { ...body, actorRef: body.conversationRef, conversationRef: body.actorRef },
      ],
      ['foreign account ref', { ...body, actorRef: foreign!.id }],
      ['other provider', { ...body, provider: 'discord' }],
      ['other account', { ...body, accountId: discord!.id }],
      ['other version', { ...body, accountVersion: body.accountVersion + 1 }],
      ['other project', { ...body, projectId: w.p.analyticsProject }],
      ['more commands', { ...body, commands: ['status', 'draft'] }],
      ['later expiry', { ...body, expiresAt: later }],
      ['telegram body', { externalUserId: 1, chatId: 1 }],
    ];
    for (const [label, v] of variants) {
      const res = await w.dave.post(approve(code.id), v, w.h);
      expect([label, res.status, res.body.code]).toEqual([label, 409, mismatch]);
    }
    for (const bad of [
      { ...body, extra: true },
      { ...body, actorRef: 'not-a-uuid' },
      (({ expiresAt: _e, ...rest }) => rest)(body),
    ]) {
      await w.dave.post(approve(code.id), bad, w.h).expect(400);
    }
    expect(await state(code.id)).toEqual({ state: 'claimed', bindings: 0, receipts: 0 });
    const ok = await w.dave.post(approve(code.id), body, w.h).expect(201);
    await unbind(w.dave, ok.body.id as string);
  });

  it('refuses after the account changed or became unverified; a fresh review succeeds', async () => {
    const { code, review: r } = await claimSlack(w, w.dave, { user: 'U0S3', channel: 'D0S3' });
    const stale: ChannelProviderApproval = r.approval!;
    // Other references: the account becomes unverified until checked again.
    await w.alice
      .put(
        w.base('slack'),
        {
          credentials: { ...REFS.slack, botToken: 'env:SLACK_OTHER_BOT' },
          expectedVersion: r.account.version,
        },
        w.h,
      )
      .expect(200);
    const fresh1 = await review(w.dave, code.id);
    expect(fresh1.approval).toBeNull();
    const unverified = await w.dave
      .post(approve(code.id), { ...stale, accountVersion: fresh1.account.version }, w.h)
      .expect(409);
    expect(unverified.body.code).toBe('channel_account_unverified');
    // Back to the reviewed workspace and verified: the old review names an old version.
    await w.connect('slack');
    const old = await w.dave.post(approve(code.id), stale, w.h).expect(409);
    expect(old.body.code).toBe(mismatch);
    expect(await state(code.id)).toEqual({ state: 'claimed', bindings: 0, receipts: 0 });
    const fresh = await review(w.dave, code.id);
    expect(fresh.approval!.accountVersion).toBeGreaterThan(stale.accountVersion);
    const ok = await w.dave.post(approve(code.id), fresh.approval, w.h).expect(201);
    await unbind(w.dave, ok.body.id as string);
  });

  it('refuses an expired request', async () => {
    const { code, review: r } = await claimSlack(w, w.dave, { user: 'U0S4', channel: 'D0S4' });
    await w.q(
      `UPDATE channel_binding_challenges SET expires_at=now() - interval '1 second' WHERE id=$1`,
      [code.id],
    );
    const res = await w.dave.post(approve(code.id), r.approval, w.h).expect(409);
    expect(res.body.code).toBe('channel_challenge_closed');
    const after = await review(w.dave, code.id);
    expect(after).toMatchObject({ state: 'expired', approval: null });
    expect(await state(code.id)).toEqual({ state: 'claimed', bindings: 0, receipts: 0 });
  });

  it('rolls back completely when the conversation is already bound', async () => {
    const first = await claimSlack(w, w.bob, { user: 'U0S5B', channel: 'D0SHARED' });
    const bound = await w.bob.post(approve(first.code.id), first.review.approval, w.h).expect(201);
    const second = await claimSlack(w, w.dave, { user: 'U0S5D', channel: 'D0SHARED' });
    const res = await w.dave.post(approve(second.code.id), second.review.approval, w.h).expect(409);
    expect(res.body.code).toBe('channel_binding_exists');
    expect(await state(second.code.id)).toEqual({ state: 'claimed', bindings: 0, receipts: 0 });
    await unbind(w.bob, bound.body.id as string);
  });
});

describe('Slice 21 follow-up: provider callbacks and membership', () => {
  it('does not claim through a forged callback', async () => {
    const code = ChannelAdapterChallengeCreated.parse(
      (
        await w.dave
          .post(
            `${w.base('slack')}/challenges`,
            { projectId: w.p.commerceProject, commands: ['status'] },
            w.h,
          )
          .expect(201)
      ).body,
    );
    const path = (await w.overview(w.alice, 'slack')).account!.ingressPath!;
    const raw = slackMessage(code.pairText, { eventId: 'EvForged1', user: 'U0X', channel: 'D0X' });
    await w.api.anon.post(path, raw, slackHeaders(raw, undefined, 'forged-secret')).expect(401);
    expect(await state(code.id)).toEqual({ state: 'pending', bindings: 0, receipts: 0 });
    expect(
      await w.q(`SELECT 1 FROM channel_inbound_receipts WHERE external_event_id='EvForged1'`),
    ).toEqual([]);
    const r = await review(w.dave, code.id);
    expect(r).toMatchObject({ claimed: null, approval: null, viewer: { canApprove: false } });
  });

  it('refuses a suspended member', async () => {
    const { code, review: r } = await claimSlack(w, w.dave, { user: 'U0S6', channel: 'D0S6' });
    const dave = (await w.dave.get('/v1/me').expect(200)).body.id as string;
    await w.q(`UPDATE memberships SET state='suspended' WHERE tenant_id=$1 AND user_id=$2`, [
      w.tenant,
      dave,
    ]);
    await w.dave.post(approve(code.id), r.approval, w.h).expect(404);
    expect(await state(code.id)).toEqual({ state: 'claimed', bindings: 0, receipts: 0 });
  });
});
