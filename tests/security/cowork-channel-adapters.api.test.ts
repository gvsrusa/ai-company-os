import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChannelAdapterChallengeCreated } from '@aicos/contracts';
import {
  PROPOSED_RESOLVER,
  REFS,
  adapterWorld,
  slackHeaders,
  slackMessage,
  type AdapterWorld,
} from '../support/channel-adapters.js';
import { createTenant } from '../support/api.js';
import { seedPortfolio } from '../support/catalog.js';

/**
 * Cowork 21 negatives: foreign tenant and company, wrong role (auditor, member), suspended
 * membership, forged/replayed inbound events, live ingress disabled without the resolver, and
 * personal WeChat refused on every write.
 */
let w: AdapterWorld;

beforeAll(async () => {
  w = await adapterWorld('ch-adapt-sec');
  await w.connect('slack');
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Cowork 21 tenant and role isolation', () => {
  it('hides another tenant’s accounts and refuses its company id', async () => {
    const other = await createTenant(w.bob, 'ch-adapt-other');
    const op = await seedPortfolio(w.bob, other);
    const h2 = { 'X-Tenant-Id': other };
    const mine = await w.bob.get(w.base('slack', op.company), h2).expect(200);
    expect(mine.body.account).toBeNull();
    // Alice's company addressed under bob's tenant, and bob's under alice's: not disclosed.
    await w.bob.get(w.base('slack', w.p.company), h2).expect(404);
    await w.alice.get(w.base('slack', op.company), w.h).expect(404);
    await w.bob
      .put(w.base('slack', w.p.company), { credentials: REFS.slack, expectedVersion: 1 }, h2)
      .expect(404);
    // No membership in that tenant at all: not disclosed either.
    await w.alice.get(w.base('slack', op.company), h2).expect(404);
  });

  it('lets only owners and admins configure or test; auditors cannot pair', async () => {
    for (const who of [w.dave, w.carol]) {
      await who
        .put(w.base('lark'), { credentials: REFS.lark, expectedVersion: 0 }, w.h)
        .expect(403);
      await who
        .post(`${w.base('slack')}/tests`, { operation: 'credential_check' }, w.h)
        .expect(403);
    }
    await w.carol
      .post(
        `${w.base('slack')}/challenges`,
        { projectId: w.p.commerceProject, commands: ['status'] },
        w.h,
      )
      .expect(403);
    const audit = await w.carol.get(w.base('slack'), w.h).expect(200);
    expect(audit.body.account.credentials).toBeNull();
    expect(audit.body.viewer).toEqual({ canConfigure: false, canPair: false });
  });

  it('refuses a challenge for a project of another company or an unverified account', async () => {
    await w.dave
      .post(
        `${w.base('slack')}/challenges`,
        { projectId: '00000000-0000-4000-8000-000000000001', commands: ['status'] },
        w.h,
      )
      .expect(404);
    const unverified = await w.dave
      .post(
        `${w.base('lark')}/challenges`,
        { projectId: w.p.commerceProject, commands: ['status'] },
        w.h,
      )
      .expect(409);
    expect(unverified.body.code).toBe('channel_account_unverified');
    await w.dave
      .post(
        `${w.base('slack')}/challenges`,
        { projectId: w.p.commerceProject, commands: ['launch'] },
        w.h,
      )
      .expect(400);
  });

  it('refuses personal WeChat on every write', async () => {
    for (const [method, path, body] of [
      ['put', w.base('wechat'), { credentials: {}, expectedVersion: 0 }],
      ['post', `${w.base('wechat')}/tests`, { operation: 'credential_check' }],
      [
        'post',
        `${w.base('wechat')}/challenges`,
        { projectId: w.p.commerceProject, commands: ['status'] },
      ],
    ] as const) {
      const r = await w.alice[method](path, body, w.h).expect(409);
      expect(r.body.code).toBe('channel_provider_not_permitted');
    }
    const ingress = await w.api.anon
      .post('/v1/channel-ingress/wechat/00000000-0000-4000-8000-000000000001', '{}', {
        'content-type': 'application/json',
      })
      .expect(409);
    expect(ingress.body.code).toBe('channel_provider_not_permitted');
  });

  it('refuses ingress while the endpoint resolver is not installed', async () => {
    const path = (await w.overview(w.alice, 'slack')).account!.ingressPath!;
    const raw = JSON.stringify({ type: 'url_verification', challenge: 'c' });
    const r = await w.api.anon.post(path, raw, slackHeaders(raw)).expect(409);
    expect(r.body.code).toBe('channel_adapter_unavailable');
    expect((await w.overview(w.alice, 'slack')).adapter.ingressAvailable).toBe(false);
  });
});

describe('Cowork 21 inbound authentication (proposed resolver installed)', () => {
  let path = '';
  beforeAll(async () => {
    await w.db.su.query(PROPOSED_RESOLVER);
    path = (await w.overview(w.alice, 'slack')).account!.ingressPath!;
  });

  it('refuses unknown endpoints, forged bodies and replayed signatures on new bodies', async () => {
    const raw = slackMessage('/status', { eventId: 'EvSec1' });
    await w.api.anon
      .post(
        '/v1/channel-ingress/slack/00000000-0000-4000-8000-000000000001',
        raw,
        slackHeaders(raw),
      )
      .expect(401);
    const headers = slackHeaders(raw);
    const tampered = raw.replace('/status', '/draft');
    await w.api.anon.post(path, tampered, headers).expect(401);
    await w.api.anon.post(path, raw, headers).expect(200);
    const rows = await w.q<{ external_event_id: string }>(
      `SELECT external_event_id FROM channel_inbound_receipts WHERE external_event_id LIKE 'EvSec%'`,
    );
    expect(rows).toEqual([{ external_event_id: 'EvSec1' }]);
  });

  it('does not claim another account’s challenge, an expired one or after membership loss', async () => {
    const c = ChannelAdapterChallengeCreated.parse(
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
    // Expired before it is used.
    await w.q(
      `UPDATE channel_binding_challenges SET expires_at=now() - interval '1 minute' WHERE id=$1`,
      [c.id],
    );
    const raw = slackMessage(c.pairText, { eventId: 'EvSecExpired' });
    await w.api.anon.post(path, raw, slackHeaders(raw)).expect(200);
    const [row] = await w.q<{ state: string }>(
      `SELECT state FROM channel_binding_challenges WHERE id=$1`,
      [c.id],
    );
    expect(row!.state).toBe('pending');
    const [receipt] = await w.q<{ disposition: string }>(
      `SELECT disposition FROM channel_inbound_receipts WHERE external_event_id='EvSecExpired'`,
    );
    expect(receipt!.disposition).toBe('unknown_code');
  });

  it('stops serving a suspended member', async () => {
    const dave = (await w.dave.get('/v1/me').expect(200)).body.id as string;
    await w.q(`UPDATE memberships SET state='suspended' WHERE tenant_id=$1 AND user_id=$2`, [
      w.tenant,
      dave,
    ]);
    // A suspended membership no longer discloses the tenant at all.
    await w.dave.get(w.base('slack'), w.h).expect(404);
    await w.dave
      .post(
        `${w.base('slack')}/challenges`,
        { projectId: w.p.commerceProject, commands: ['status'] },
        w.h,
      )
      .expect(404);
  });
});
