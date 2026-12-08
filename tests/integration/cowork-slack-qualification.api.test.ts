import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChannelAdapterOverview } from '@aicos/contracts';
import {
  REFS,
  SLACK_TEAM,
  adapterWorld,
  slackHeaders,
  slackMessage,
  type AdapterWorld,
} from '../support/channel-adapters.js';
import {
  approveClaim,
  credentialTest,
  dispositions,
  openCode,
  sendsOf,
  textTest,
} from '../support/channel-qualification.js';

/**
 * Cowork 21b — Slack qualification suite against the loopback stand-in, real Keycloak principals
 * and PostgreSQL as app_runtime on the migrated 0244 path. Each operation is exercised on its
 * own: credential check, authenticated inbound event and pairing, text delivery (confirmed,
 * rate-limited, ambiguous, refused) and revocation (local disconnect, provider-side revocation).
 * A pass here is stand-in evidence only: live qualification needs an authorized Slack workspace,
 * which this host does not have, so every live record stays blocked.
 */
let w: AdapterWorld;
let path = '';
let bindingId = '';

beforeAll(async () => {
  w = await adapterWorld('slack-qual');
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('Slack credential check', () => {
  it('verifies the workspace and keeps every operation unqualified', async () => {
    // No account yet: the check is refused rather than run.
    await w.alice
      .post(`${w.base('slack')}/tests`, { operation: 'credential_check' }, w.h)
      .expect(409);
    const ok = await w.connect('slack');
    expect(ok).toMatchObject({
      outcome: 'passed',
      delivery: null,
      evidenceScope: 'loopback_stand_in',
      qualifies: false,
      observed: { externalAccountId: SLACK_TEAM, actorId: 'UBOT' },
    });
    const o = ok.overview;
    expect(o.account?.status).toBe('verified');
    for (const q of o.qualification) {
      expect(q.state).not.toBe('qualified');
      expect(q.liveEnabled).toBe(false);
      expect(q.evidence?.live).toMatchObject({ current: false, transport: null });
    }
    const byOp = Object.fromEntries(o.qualification.map((q) => [q.operation, q]));
    expect(byOp.credential_check).toMatchObject({
      state: 'not_run',
      reason: 'no_live_evidence',
      evidence: {
        standIn: {
          suite: 'cowork-slack-qualification',
          transport: 'loopback_stand_in',
          qualifies: false,
        },
        live: {
          result: 'blocked',
          missingPrerequisite: 'authorized_slack_workspace_and_installed_app',
        },
      },
    });
    expect(byOp.document_return).toMatchObject({
      state: 'unsupported',
      reason: 'return_custody_unrepresentable',
      evidence: { standIn: null, live: { missingPrerequisite: 'provider_return_custody_schema' } },
    });
    path = o.account!.ingressPath!;
  });

  it('marks the account unverified on invalid credentials and recovers on correct ones', async () => {
    const before = await w.overview(w.alice, 'slack');
    await w.alice
      .put(
        w.base('slack'),
        {
          credentials: { botToken: 'env:BAD', signingSecret: 'env:SLACK_SIGNING' },
          expectedVersion: before.account!.version,
        },
        w.h,
      )
      .expect(200);
    const bad = await credentialTest(w, 'slack');
    expect(bad).toMatchObject({ outcome: 'rejected', reason: 'token_rejected', delivery: null });
    expect(bad.overview.account?.status).toBe('unverified');
    // An unverified account takes no callbacks.
    const raw = slackMessage('hello', { eventId: 'EvUnverified1' });
    await w.api.anon.post(path, raw, slackHeaders(raw)).expect(401);
    const back = await w.connect('slack');
    expect(back.overview.account?.credentials).toEqual(REFS.slack);
    expect(back.overview.account?.status).toBe('verified');
  });
});

describe('Slack inbound event and pairing', () => {
  it('answers the signed URL verification and refuses forged or stale requests', async () => {
    const raw = JSON.stringify({ type: 'url_verification', challenge: 'q-1' });
    expect((await w.api.anon.post(path, raw, slackHeaders(raw)).expect(200)).body).toEqual({
      challenge: 'q-1',
    });
    await w.api.anon.post(path, raw, slackHeaders(raw, undefined, 'wrong-secret')).expect(401);
    const stale = Math.floor(Date.now() / 1000) - 400;
    await w.api.anon.post(path, raw, slackHeaders(raw, stale)).expect(401);
  });

  it('pairs a person from a direct message after web approval; a redelivery changes nothing', async () => {
    const code = await openCode(w, w.dave, 'slack');
    const raw = slackMessage(code.pairText, {
      eventId: 'EvPair1',
      user: 'U0DAVE',
      channel: 'D0DAVE',
    });
    await w.api.anon.post(path, raw, slackHeaders(raw)).expect(200);
    // Slack redelivers with X-Slack-Retry-Num; the event ID makes it a repeat.
    await w.api.anon
      .post(path, raw, {
        ...slackHeaders(raw),
        'x-slack-retry-num': '1',
        'x-slack-retry-reason': 'http_timeout',
      })
      .expect(200);
    expect(await dispositions(w, ['EvPair1'])).toEqual({ EvPair1: 'claimed' });
    // The callback bound nothing: the person approves in web.
    expect(await w.q(`SELECT 1 FROM channel_bindings WHERE challenge_id=$1`, [code.id])).toEqual(
      [],
    );
    const { review, binding } = await approveClaim(w, w.dave, code.id);
    expect(review.claimed).toMatchObject({ actorId: 'U0DAVE', conversationId: 'D0DAVE' });
    expect(binding).toMatchObject({
      provider: 'slack',
      status: 'active',
      external: { actorId: 'U0DAVE', conversationId: 'D0DAVE' },
    });
    bindingId = binding.id;
    expect(sendsOf(w, 'slack')).toEqual([]);
  });

  it('records wrong-workspace, bot, shared-channel and command events without effect', async () => {
    const bot = JSON.parse(slackMessage('pair x', { eventId: 'EvBot1' }));
    bot.event.bot_id = 'B1';
    const cases = [
      slackMessage('hi', { eventId: 'EvTeam1', team: 'T0OTHER' }),
      JSON.stringify(bot),
      slackMessage('/status', { eventId: 'EvShared2', im: false }),
      slackMessage('/status', { eventId: 'EvCmd2' }),
    ];
    for (const raw of cases) await w.api.anon.post(path, raw, slackHeaders(raw)).expect(200);
    expect(await dispositions(w, ['EvTeam1', 'EvBot1', 'EvShared2', 'EvCmd2'])).toEqual({
      EvTeam1: 'wrong_account',
      EvBot1: 'from_bot',
      EvShared2: 'not_direct',
      EvCmd2: 'command_unqualified',
    });
    expect(sendsOf(w, 'slack')).toEqual([]);
  });
});

describe('Slack text delivery', () => {
  it('confirms delivery to exactly the paired conversation', async () => {
    const t = await textTest(w, 'slack', bindingId, { expectedRevision: 1 });
    expect(t).toMatchObject({
      outcome: 'passed',
      delivery: 'confirmed',
      evidenceScope: 'loopback_stand_in',
      qualifies: false,
    });
    expect(t.providerMessageRef).toMatch(/^D0DAVE:\d+\.0001$/);
    const sent = sendsOf(w, 'slack');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toMatchObject({ channel: 'D0DAVE', unfurl_links: false });
    // The test does not move the record.
    expect(t.overview.qualification.find((q) => q.operation === 'text_delivery')?.state).toBe(
      'not_run',
    );
  });

  it('distinguishes a rate limit, a definitive refusal and an ambiguous send', async () => {
    w.standIn.script('slack', 'rate_limited');
    const limited = await textTest(w, 'slack', bindingId);
    expect(limited).toMatchObject({
      outcome: 'rate_limited',
      delivery: 'bounded_retry',
      retryAfterSeconds: 7,
    });

    w.standIn.script('slack', 'refused');
    const refused = await textTest(w, 'slack', bindingId);
    expect(refused).toMatchObject({
      outcome: 'rejected',
      reason: 'recipient_unavailable',
      delivery: 'definitive_refusal',
      providerMessageRef: null,
    });

    const before = sendsOf(w, 'slack').length;
    w.standIn.script('slack', 'ambiguous');
    const unknown = await textTest(w, 'slack', bindingId);
    expect(unknown).toMatchObject({
      outcome: 'unknown',
      delivery: 'unknown',
      providerMessageRef: null,
    });
    // Exactly one attempt reached the provider: an unknown outcome is never resent automatically.
    expect(sendsOf(w, 'slack').length).toBe(before + 1);
  });
});

describe('Slack revocation', () => {
  it('stops at the local disconnect: no send to a disconnected binding', async () => {
    await w.dave
      .post(`/v1/channel-bindings/${bindingId}/disconnect`, { expectedRevision: 1 }, w.h)
      .expect(200);
    const before = sendsOf(w, 'slack').length;
    await w.alice
      .post(`${w.base('slack')}/tests`, { operation: 'text_delivery', bindingId }, w.h)
      .expect(404);
    expect(sendsOf(w, 'slack').length).toBe(before);
  });

  it('observes provider-side revocation at the next credential check', async () => {
    w.standIn.revoked.add('slack');
    try {
      const t = await credentialTest(w, 'slack');
      expect(t).toMatchObject({ outcome: 'rejected', reason: 'token_rejected' });
      expect(t.overview.account?.status).toBe('unverified');
      const raw = slackMessage('hello', { eventId: 'EvRevoked1' });
      await w.api.anon.post(path, raw, slackHeaders(raw)).expect(401);
      const o = ChannelAdapterOverview.parse(
        (await w.dave.get(w.base('slack'), w.h).expect(200)).body,
      );
      expect(o.qualification.every((q) => q.state !== 'qualified')).toBe(true);
    } finally {
      w.standIn.revoked.delete('slack');
    }
  });
});
