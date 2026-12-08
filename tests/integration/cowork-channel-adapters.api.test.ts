import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ChannelAdapterChallengeCreated,
  ChannelAdapterOverview,
  ChannelAdapterProvider,
  ChannelAdapterTest,
} from '@aicos/contracts';
import {
  REFS,
  SLACK_TEAM,
  adapterWorld,
  slackHeaders,
  slackMessage,
  type AdapterWorld,
} from '../support/channel-adapters.js';

/**
 * Cowork 21 against a loopback stand-in, real Keycloak principals and PostgreSQL as app_runtime
 * on the shared transport identity of migration 0235: one qualification record per provider and
 * operation (none enabled), provider accounts stored as references, credential checks per
 * provider, pairing challenges, and authenticated Slack ingress (signature, handshake, claim,
 * deduplication, staleness and the unqualified-command refusal).
 */
let w: AdapterWorld;

beforeAll(async () => {
  w = await adapterWorld('ch-adapt-int');
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Cowork 21 qualification records', () => {
  it('shows six records per provider, none qualified or enabled, WeChat blocked', async () => {
    for (const provider of ChannelAdapterProvider.options) {
      const o = await w.overview(w.dave, provider);
      expect(o.provider).toBe(provider);
      expect(o.account).toBeNull();
      expect(o.adapter.liveEnabled).toBe(false);
      expect(o.qualification.map((q) => q.operation)).toEqual([
        'credential_check',
        'inbound_event',
        'text_delivery',
        'document_return',
        'image_return',
        'revocation',
      ]);
      for (const q of o.qualification) {
        expect(q.liveEnabled).toBe(false);
        expect(q.state).not.toBe('qualified');
        // Cowork 21b: Slack, Discord and WeCom carry manifest evidence; the others none yet.
        if (['slack', 'discord', 'wecom'].includes(provider))
          expect(q.evidence?.live.current).toBe(false);
        else expect(q.evidence).toBeNull();
      }
      if (provider === 'wechat') {
        expect(o.qualification.every((q) => q.state === 'blocked')).toBe(true);
        expect(o.credentialRoles).toEqual([]);
        expect(o.adapter.standInAvailable).toBe(false);
        expect(o.viewer).toEqual({ canConfigure: false, canPair: false });
      } else {
        expect(o.adapter.standInAvailable).toBe(true);
        const files = o.qualification.filter((q) => q.operation.endsWith('_return'));
        expect(files.every((q) => q.state === 'unsupported')).toBe(true);
      }
    }
    const wecom = await w.overview(w.dave, 'wecom');
    // Cowork 21b: WeCom callbacks are decrypted now; the operation still has no live evidence.
    expect(wecom.qualification.find((q) => q.operation === 'inbound_event')).toMatchObject({
      state: 'not_run',
      reason: 'no_live_evidence',
    });
  });

  it('is not served for Telegram or unknown providers on this route', async () => {
    // Telegram keeps its own static route and shape.
    const tg = await w.alice.get(w.base('telegram'), w.h).expect(200);
    expect(tg.body.adapter.provider).toBe('telegram');
    await w.alice.get(w.base('teams'), w.h).expect(404);
  });
});

describe('Cowork 21 accounts and credential checks', () => {
  it('stores references, hides them from members, and checks each provider separately', async () => {
    for (const provider of ['slack', 'discord', 'wecom', 'lark', 'dingtalk'] as const) {
      const t = await w.connect(provider);
      expect(t).toMatchObject({
        provider,
        operation: 'credential_check',
        outcome: 'passed',
        evidenceScope: 'loopback_stand_in',
        qualifies: false,
      });
      expect(t.overview.account?.status).toBe('verified');
      // A passing stand-in check never moves the qualification record.
      expect(t.overview.qualification.find((q) => q.operation === 'credential_check')?.state).toBe(
        'not_run',
      );
    }
    const slack = await w.overview(w.alice, 'slack');
    expect(slack.account).toMatchObject({
      externalAccountId: SLACK_TEAM,
      displayName: 'Stand-in',
      credentials: REFS.slack,
    });
    expect(slack.account?.ingressPath).toBe(`/v1/channel-ingress/slack/${slack.account?.id}`);
    expect((await w.overview(w.alice, 'discord')).account?.externalAccountId).toBe('424242');
    // ADR-0248: the corporation and its application.
    expect((await w.overview(w.alice, 'wecom')).account?.externalAccountId).toBe(
      'wwstandin01/1000002',
    );
    expect((await w.overview(w.alice, 'lark')).account?.externalAccountId).toBe('cli_standin01');
    expect((await w.overview(w.alice, 'dingtalk')).account?.externalAccountId).toBe(
      'dingstandin01',
    );
    const member = await w.overview(w.dave, 'slack');
    expect(member.account?.credentials).toBeNull();
    expect(member.account?.ingressPath).toBeNull();
    expect(member.viewer).toEqual({ canConfigure: false, canPair: true });
    // Stored as references only, in role order, never as values.
    const rows = await w.q<{ provider: string; credential_refs: string[] }>(
      `SELECT provider, credential_refs FROM channel_accounts WHERE company_id=$1 ORDER BY provider`,
      [w.p.company],
    );
    expect(rows.find((r) => r.provider === 'slack')?.credential_refs).toEqual([
      'env:SLACK_BOT',
      'env:SLACK_SIGNING',
    ]);
    expect(JSON.stringify(rows)).not.toContain('xoxb-');
  });

  it('rejects stale versions and leaves new references unverified until checked again', async () => {
    const before = await w.overview(w.alice, 'discord');
    const stale = await w.alice
      .put(w.base('discord'), { credentials: REFS.discord, expectedVersion: 0 }, w.h)
      .expect(412);
    expect(stale.body.status).toBe(412);
    const saved = ChannelAdapterOverview.parse(
      (
        await w.alice
          .put(
            w.base('discord'),
            {
              credentials: { botToken: 'env:BAD', publicKey: 'env:DISCORD_PUBLIC' },
              expectedVersion: before.account!.version,
            },
            w.h,
          )
          .expect(200)
      ).body,
    );
    expect(saved.account?.status).toBe('unverified');
    const t = ChannelAdapterTest.parse(
      (
        await w.alice
          .post(`${w.base('discord')}/tests`, { operation: 'credential_check' }, w.h)
          .expect(200)
      ).body,
    );
    expect(t).toMatchObject({ outcome: 'rejected', reason: 'token_rejected' });
    expect(t.overview.account?.status).toBe('unverified');
    await w.connect('discord');
  });

  it('refuses unsupported operations and file returns with stable codes', async () => {
    const img = await w.alice
      .post(`${w.base('slack')}/tests`, { operation: 'image_return' }, w.h)
      .expect(409);
    expect(img.body.code).toBe('channel_operation_unsupported');
    const missing = await w.alice
      .post(
        `${w.base('slack')}/tests`,
        { operation: 'text_delivery', bindingId: '00000000-0000-4000-8000-000000000009' },
        w.h,
      )
      .expect(404);
    expect(missing.body.status).toBe(404);
    const bad = await w.alice
      .put(w.base('slack'), { credentials: { botToken: 'xoxb-raw' }, expectedVersion: 1 }, w.h)
      .expect(400);
    expect(bad.body.status).toBe(400);
  });
});

describe('Cowork 21 pairing challenges', () => {
  it('creates a one-use code on the provider account; only its hash is kept', async () => {
    const c = ChannelAdapterChallengeCreated.parse(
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
    expect(c.pairText).toBe(`pair ${c.code}`);
    const [row] = await w.q<{
      provider: string;
      bot_id: string | null;
      account_id: string;
      code_hash: string;
    }>(
      `SELECT provider, bot_id, account_id, code_hash FROM channel_binding_challenges WHERE id=$1`,
      [c.id],
    );
    const slack = await w.overview(w.alice, 'slack');
    expect(row).toMatchObject({ provider: 'slack', bot_id: null, account_id: slack.account!.id });
    expect(row!.code_hash).not.toContain(c.code);
    expect((await w.overview(w.dave, 'slack')).challenge?.id).toBe(c.id);
    // Another person's open challenge is not shown.
    expect((await w.overview(w.alice, 'slack')).challenge).toBeNull();
  });
});

describe('Cowork 21 Slack ingress (0244 endpoint resolver, ordinarily migrated)', () => {
  let path = '';
  beforeAll(async () => {
    path = (await w.overview(w.alice, 'slack')).account!.ingressPath!;
  });

  it('answers a signed URL verification and refuses forged or stale signatures', async () => {
    const raw = JSON.stringify({ type: 'url_verification', token: 'x', challenge: 'c-123' });
    const ok = await w.api.anon.post(path, raw, slackHeaders(raw)).expect(200);
    expect(ok.body).toEqual({ challenge: 'c-123' });
    await w.api.anon.post(path, raw, slackHeaders(raw, undefined, 'not-the-secret')).expect(401);
    await w.api.anon
      .post(path, raw, slackHeaders(raw, Math.floor(Date.now() / 1000) - 600))
      .expect(401);
    await w.api.anon.post(path, raw, { 'content-type': 'application/json' }).expect(401);
    // Another provider's path for the same account resolves nothing.
    await w.api.anon.post(path.replace('/slack/', '/discord/'), raw, slackHeaders(raw)).expect(401);
  });

  it('claims a challenge from a direct message once; a replay changes nothing', async () => {
    const c = ChannelAdapterChallengeCreated.parse(
      (
        await w.bob
          .post(
            `${w.base('slack')}/challenges`,
            { projectId: w.p.commerceProject, commands: ['status'] },
            w.h,
          )
          .expect(201)
      ).body,
    );
    const raw = slackMessage(c.pairText, { eventId: 'EvClaim1', user: 'U0BOB', channel: 'D0BOB' });
    await w.api.anon.post(path, raw, slackHeaders(raw)).expect(200);
    const [row] = await w.q<{
      state: string;
      code_hash: string | null;
      actor: string;
      conv: string;
    }>(
      `SELECT c.state, c.code_hash, a.external_id AS actor, v.external_id AS conv
         FROM channel_binding_challenges c
         JOIN channel_external_ids a ON a.id=c.claimed_actor_ref_id
         JOIN channel_external_ids v ON v.id=c.claimed_conversation_ref_id
        WHERE c.id=$1`,
      [c.id],
    );
    expect(row).toEqual({ state: 'claimed', code_hash: null, actor: 'U0BOB', conv: 'D0BOB' });
    await w.api.anon.post(path, raw, slackHeaders(raw)).expect(200);
    const receipts = await w.q<{ disposition: string }>(
      `SELECT disposition FROM channel_inbound_receipts WHERE external_event_id='EvClaim1'`,
    );
    expect(receipts).toEqual([{ disposition: 'claimed' }]);
  });

  it('records shared-channel, foreign-workspace and command messages without effect', async () => {
    const cases = [
      [slackMessage('/status', { eventId: 'EvCmd1' }), 'command_unqualified'],
      [slackMessage('/status', { eventId: 'EvShared1', im: false }), 'not_direct'],
      [slackMessage('/status', { eventId: 'EvForeign1', team: 'T0OTHER' }), 'wrong_account'],
      [slackMessage(`pair ${'A'.repeat(32)}`, { eventId: 'EvCode1' }), 'unknown_code'],
    ] as const;
    for (const [raw] of cases) await w.api.anon.post(path, raw, slackHeaders(raw)).expect(200);
    const rows = await w.q<{ external_event_id: string; disposition: string }>(
      `SELECT external_event_id, disposition FROM channel_inbound_receipts
        WHERE external_event_id = ANY($1) ORDER BY external_event_id`,
      [cases.map(([raw]) => JSON.parse(raw).event_id as string)],
    );
    expect(Object.fromEntries(rows.map((r) => [r.external_event_id, r.disposition]))).toEqual({
      EvCmd1: 'command_unqualified',
      EvShared1: 'not_direct',
      EvForeign1: 'wrong_account',
      EvCode1: 'unknown_code',
    });
    // Receipts are content-free.
    const cols = await w.q<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name='channel_inbound_receipts'`,
    );
    expect(cols.map((c) => c.column_name)).not.toContain('text');
  });
});
