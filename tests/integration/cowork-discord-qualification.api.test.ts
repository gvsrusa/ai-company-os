import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChannelIngressAck } from '@aicos/contracts';
import { adapterWorld, type AdapterWorld } from '../support/channel-adapters.js';
import {
  DISCORD_APP,
  approveClaim,
  credentialTest,
  discordCommand,
  discordHeaders,
  dispositions,
  openCode,
  otherDiscordKey,
  sendsOf,
  textTest,
} from '../support/channel-qualification.js';

/**
 * Cowork 21b — Discord qualification suite against the loopback stand-in, real Keycloak
 * principals and PostgreSQL as app_runtime on the migrated 0244 path. Application/bot identity,
 * Ed25519-signed interactions of the configured application (DMs included, which carry no
 * guild), PING, a human pairing interaction, guild/group-DM/DM confusion, duplicate interactions,
 * channel message receipts, rate limit, ambiguous send and revoked bot access. Stand-in evidence
 * only: no authorized Discord application or server is available on this host.
 */
let w: AdapterWorld;
let path = '';
let bindingId = '';
const PERSON = '770000000000000042';
const DM = '880000000000000042';

beforeAll(async () => {
  w = await adapterWorld('discord-qual');
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Discord credential check', () => {
  it('verifies the bot as the application and keeps every operation unqualified', async () => {
    const t = await w.connect('discord');
    expect(t).toMatchObject({
      outcome: 'passed',
      qualifies: false,
      evidenceScope: 'loopback_stand_in',
      observed: { externalAccountId: DISCORD_APP, actorId: DISCORD_APP },
    });
    for (const q of t.overview.qualification) {
      expect(q.state).not.toBe('qualified');
      expect(q.evidence?.live.missingPrerequisite).toMatch(
        /^(authorized_discord_application_and_test_server|provider_return_custody_schema)$/,
      );
    }
    path = t.overview.account!.ingressPath!;
  });

  it('rejects an invalid bot token and leaves the account unverified', async () => {
    const before = await w.overview(w.alice, 'discord');
    await w.alice
      .put(
        w.base('discord'),
        {
          credentials: { botToken: 'env:BAD', publicKey: 'env:DISCORD_PUBLIC' },
          expectedVersion: before.account!.version,
        },
        w.h,
      )
      .expect(200);
    // `BAD` is not a Discord-shaped token: it is never sent, and the check is rejected.
    const bad = await credentialTest(w, 'discord');
    expect(bad).toMatchObject({ outcome: 'rejected' });
    expect(bad.overview.account?.status).toBe('unverified');
    await w.connect('discord');
  });
});

describe('Discord interactions', () => {
  it('answers a signed PING and refuses a forged, foreign-key or stale one', async () => {
    const raw = JSON.stringify({ type: 1, id: '1', application_id: DISCORD_APP });
    const pong = await w.api.anon.post(path, raw, discordHeaders(raw)).expect(200);
    expect(ChannelIngressAck.parse(pong.body)).toEqual({ type: 1 });
    await w.api.anon.post(path, raw, discordHeaders(raw, undefined, otherDiscordKey)).expect(401);
    await w.api.anon
      .post(path, raw, discordHeaders(raw, Math.floor(Date.now() / 1000) - 400))
      .expect(401);
    const tampered = JSON.stringify({ type: 1, id: '2', application_id: DISCORD_APP });
    await w.api.anon.post(path, tampered, discordHeaders(raw)).expect(401);
  });

  it('pairs a person from a bot DM (no guild) after web approval; a duplicate changes nothing', async () => {
    const code = await openCode(w, w.dave, 'discord');
    const raw = discordCommand('pair', {
      value: code.code,
      id: '990000000000000001',
      user: PERSON,
      channel: DM,
    });
    const ack = await w.api.anon.post(path, raw, discordHeaders(raw)).expect(200);
    expect(ChannelIngressAck.parse(ack.body)).toMatchObject({ type: 4, data: { flags: 64 } });
    await w.api.anon.post(path, raw, discordHeaders(raw)).expect(200);
    expect(await dispositions(w, ['990000000000000001'])).toEqual({
      '990000000000000001': 'claimed',
    });
    const { review, binding } = await approveClaim(w, w.dave, code.id);
    expect(review.claimed).toMatchObject({ actorId: PERSON, conversationId: DM });
    expect(binding).toMatchObject({ provider: 'discord', status: 'active' });
    bindingId = binding.id;
    expect(sendsOf(w, 'discord')).toEqual([]);
  });

  it('tells guild channels, group DMs, bots and other applications apart from a bot DM', async () => {
    const cases = {
      '990000000000000011': discordCommand('status', {
        id: '990000000000000011',
        guild: '660000000000000001',
      }),
      '990000000000000012': discordCommand('status', { id: '990000000000000012', context: 2 }),
      '990000000000000013': discordCommand('status', { id: '990000000000000013', bot: true }),
      '990000000000000014': discordCommand('status', { id: '990000000000000014', app: '515151' }),
      '990000000000000015': discordCommand('status', { id: '990000000000000015' }),
    };
    for (const raw of Object.values(cases))
      await w.api.anon.post(path, raw, discordHeaders(raw)).expect(200);
    expect(await dispositions(w, Object.keys(cases))).toEqual({
      '990000000000000011': 'not_direct',
      '990000000000000012': 'not_direct',
      '990000000000000013': 'from_bot',
      '990000000000000014': 'wrong_account',
      '990000000000000015': 'command_unqualified',
    });
    expect(sendsOf(w, 'discord')).toEqual([]);
  });
});

describe('Discord text delivery', () => {
  it('records the provider message ID of a confirmed send to the paired DM channel', async () => {
    const t = await textTest(w, 'discord', bindingId, { expectedRevision: 1 });
    expect(t).toMatchObject({ outcome: 'passed', delivery: 'confirmed', qualifies: false });
    expect(t.providerMessageRef).toMatch(/^\d+$/);
    const sent = sendsOf(w, 'discord');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.path).toBe(`/api/v10/channels/${DM}/messages`);
    expect(sent[0]!.body).toMatchObject({ allowed_mentions: { parse: [] } });
  });

  it('distinguishes a rate limit, a refusal and an ambiguous send', async () => {
    w.standIn.script('discord', 'rate_limited');
    expect(await textTest(w, 'discord', bindingId)).toMatchObject({
      outcome: 'rate_limited',
      delivery: 'bounded_retry',
      retryAfterSeconds: 2,
    });
    w.standIn.script('discord', 'refused');
    expect(await textTest(w, 'discord', bindingId)).toMatchObject({
      outcome: 'rejected',
      delivery: 'definitive_refusal',
    });
    const before = sendsOf(w, 'discord').length;
    w.standIn.script('discord', 'ambiguous');
    expect(await textTest(w, 'discord', bindingId)).toMatchObject({
      outcome: 'unknown',
      delivery: 'unknown',
    });
    expect(sendsOf(w, 'discord').length).toBe(before + 1);
  });
});

describe('Discord revocation', () => {
  it('observes revoked bot access on a send and at the credential check', async () => {
    w.standIn.revoked.add('discord');
    try {
      const sent = await textTest(w, 'discord', bindingId);
      expect(sent).toMatchObject({
        outcome: 'rejected',
        reason: 'token_rejected',
        delivery: 'definitive_refusal',
      });
      const t = await credentialTest(w, 'discord');
      expect(t).toMatchObject({ outcome: 'rejected', reason: 'token_rejected' });
      expect(t.overview.account?.status).toBe('unverified');
      const raw = discordCommand('status', { id: '990000000000000099' });
      await w.api.anon.post(path, raw, discordHeaders(raw)).expect(401);
    } finally {
      w.standIn.revoked.delete('discord');
    }
    await w.connect('discord');
  });

  it('stops at the local disconnect', async () => {
    const current = (await w.overview(w.dave, 'discord')).bindings.find((b) => b.id === bindingId)!;
    await w.dave
      .post(
        `/v1/channel-bindings/${bindingId}/disconnect`,
        { expectedRevision: current.revision },
        w.h,
      )
      .expect(200);
    const before = sendsOf(w, 'discord').length;
    await w.alice
      .post(`${w.base('discord')}/tests`, { operation: 'text_delivery', bindingId }, w.h)
      .expect(404);
    expect(sendsOf(w, 'discord').length).toBe(before);
  });
});
