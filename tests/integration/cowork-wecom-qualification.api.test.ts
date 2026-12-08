import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CREDS, REFS, adapterWorld, type AdapterWorld } from '../support/channel-adapters.js';
import {
  approveClaim,
  credentialTest,
  dispositions,
  openCode,
  sendsOf,
  textTest,
  wecomText,
  wecomVerifyQuery,
} from '../support/channel-qualification.js';

/**
 * Cowork 21b — corporate WeCom qualification suite (ADR-0248) against the loopback stand-in,
 * real Keycloak principals and PostgreSQL as app_runtime on the migrated 0244 path. The account
 * is one corporation **and** application; a person is the corporate member ID the provider
 * states in a signed, fresh, decrypted callback for that corporation and application. Covers
 * the URL verification handshake, cross-corporation and same-corporation/wrong-application
 * callbacks, replay, pairing, member removal (rejected recipient), provider message receipts and
 * revocation. Stand-in evidence only: no WeCom corporate application is available on this host,
 * and nothing here says anything about personal WeChat.
 */
let w: AdapterWorld;
let path = '';
let bindingId = '';
const ACCOUNT = `${CREDS.WECOM_CORP}/${CREDS.WECOM_AGENT}`;

const deliver = (m: ReturnType<typeof wecomText>) =>
  w.api.anon.post(`${path}${m.query}`, m.body, m.headers);

beforeAll(async () => {
  w = await adapterWorld('wecom-qual');
}, 240_000);
afterAll(async () => {
  await w?.close();
});

describe('WeCom organizational identity and credential check', () => {
  it('binds the account to the corporation and application, never to the corporation alone', async () => {
    const t = await w.connect('wecom');
    expect(t).toMatchObject({
      outcome: 'passed',
      qualifies: false,
      observed: {
        externalAccountId: ACCOUNT,
        actorId: CREDS.WECOM_AGENT,
        displayName: 'Stand-in app',
      },
    });
    expect(t.overview.account?.externalAccountId).toBe(ACCOUNT);
    const inbound = t.overview.qualification.find((q) => q.operation === 'inbound_event')!;
    expect(inbound).toMatchObject({
      state: 'not_run',
      reason: 'no_live_evidence',
      evidence: {
        live: { result: 'blocked', missingPrerequisite: 'authorized_wecom_corporate_application' },
      },
    });
    expect(inbound.evidence?.limits.join(' ')).toContain('no personal WeChat capability');
    path = t.overview.account!.ingressPath!;
  });

  it('rejects another application of the same corporation and a wrong secret', async () => {
    const before = await w.overview(w.alice, 'wecom');
    await w.alice
      .put(
        w.base('wecom'),
        {
          credentials: { ...REFS.wecom, agentId: 'env:WECOM_OTHER_AGENT' },
          expectedVersion: before.account!.version,
        },
        w.h,
      )
      .expect(200);
    expect(await credentialTest(w, 'wecom')).toMatchObject({
      outcome: 'rejected',
      reason: 'token_rejected',
    });
    const mid = await w.overview(w.alice, 'wecom');
    await w.alice
      .put(
        w.base('wecom'),
        {
          credentials: { ...REFS.wecom, corpSecret: 'env:BAD' },
          expectedVersion: mid.account!.version,
        },
        w.h,
      )
      .expect(200);
    const bad = await credentialTest(w, 'wecom');
    expect(bad).toMatchObject({ outcome: 'rejected' });
    expect(bad.overview.account?.status).toBe('unverified');
    expect((await w.connect('wecom')).overview.account?.externalAccountId).toBe(ACCOUNT);
  });
});

describe('WeCom callbacks', () => {
  it('answers the URL verification handshake with the decrypted echo, as plain text', async () => {
    const res = await w.api.anon
      .get(`${path}${wecomVerifyQuery('1616140317555161061')}`)
      .expect(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
    expect(res.text).toBe('1616140317555161061');
    // Encrypted for another corporation, stale or forged: refused.
    await w.api.anon.get(`${path}${wecomVerifyQuery('1', { receiver: 'wwother' })}`).expect(401);
    await w.api.anon
      .get(`${path}${wecomVerifyQuery('1', { ts: Math.floor(Date.now() / 1000) - 400 })}`)
      .expect(401);
    const forged = wecomVerifyQuery('1').replace('msg_signature=', 'msg_signature=0');
    await w.api.anon.get(`${path}${forged}`).expect(401);
    // Only WeCom verifies by GET.
    await w.api.anon
      .get(`${path.replace('/wecom/', '/slack/')}${wecomVerifyQuery('1')}`)
      .expect(404);
  });

  it('refuses forged, stale, cross-corporation and undecryptable callbacks before any record', async () => {
    const forged = wecomText('hi', { msgId: '5001', token: 'not-the-token' });
    await deliver(forged).expect(401);
    await deliver(
      wecomText('hi', { msgId: '5002', ts: Math.floor(Date.now() / 1000) - 400 }),
    ).expect(401);
    // Encrypted for another corporation (the receiver ID inside the ciphertext).
    await deliver(wecomText('hi', { msgId: '5003', receiver: 'wwother' })).expect(401);
    // Addressed inside to another corporation.
    await deliver(
      wecomText('hi', { msgId: '5004', corp: 'wwother', receiver: CREDS.WECOM_CORP }),
    ).expect(401);
    const garbled = wecomText('hi', { msgId: '5005' });
    await deliver({
      ...garbled,
      body: garbled.body.replace(/<Encrypt><!\[CDATA\[(.)/, '<Encrypt><![CDATA[A$1'),
    }).expect(401);
    expect(await dispositions(w, ['5001', '5002', '5003', '5004', '5005'])).toEqual({});
  });

  it('pairs a corporate member after web approval; a replayed callback changes nothing', async () => {
    const code = await openCode(w, w.dave, 'wecom');
    const m = wecomText(code.pairText, { member: 'zhangsan', msgId: '6001' });
    await deliver(m).expect(200);
    await deliver(m).expect(200);
    expect(await dispositions(w, ['6001'])).toEqual({ '6001': 'claimed' });
    const { review, binding } = await approveClaim(w, w.dave, code.id);
    // The member ID the provider stated, and that member's own direct destination.
    expect(review.claimed).toMatchObject({ actorId: 'zhangsan', conversationId: 'zhangsan' });
    expect(binding).toMatchObject({ provider: 'wecom', status: 'active' });
    bindingId = binding.id;
    expect(sendsOf(w, 'wecom')).toEqual([]);
  });

  it('records another application of the same corporation, stale messages and commands without effect', async () => {
    await deliver(wecomText('pair x', { msgId: '7001', agent: CREDS.WECOM_OTHER_AGENT })).expect(
      200,
    );
    await deliver(
      wecomText('/status', { msgId: '7002', createTime: Math.floor(Date.now() / 1000) - 3600 }),
    ).expect(200);
    await deliver(wecomText('/status', { msgId: '7003' })).expect(200);
    expect(await dispositions(w, ['7001', '7002', '7003'])).toEqual({
      '7001': 'wrong_account',
      '7002': 'stale',
      '7003': 'command_unqualified',
    });
  });
});

describe('WeCom text delivery', () => {
  it('records the provider msgid of a confirmed send to the paired member through the application', async () => {
    const t = await textTest(w, 'wecom', bindingId, { expectedRevision: 1 });
    expect(t).toMatchObject({ outcome: 'passed', delivery: 'confirmed', qualifies: false });
    expect(t.providerMessageRef).toMatch(/^m\d+$/);
    const sent = sendsOf(w, 'wecom');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toMatchObject({ touser: 'zhangsan', agentid: 1000002, msgtype: 'text' });
  });

  it('distinguishes frequency limits, a removed member and an ambiguous send', async () => {
    w.standIn.script('wecom', 'rate_limited');
    expect(await textTest(w, 'wecom', bindingId)).toMatchObject({
      outcome: 'rate_limited',
      delivery: 'bounded_retry',
      retryAfterSeconds: 60,
    });
    // The member left the corporation: a rejected recipient, never counted as delivered.
    w.standIn.script('wecom', 'refused');
    expect(await textTest(w, 'wecom', bindingId)).toMatchObject({
      outcome: 'rejected',
      reason: 'recipient_unavailable',
      delivery: 'definitive_refusal',
      providerMessageRef: null,
    });
    const before = sendsOf(w, 'wecom').length;
    w.standIn.script('wecom', 'ambiguous');
    expect(await textTest(w, 'wecom', bindingId)).toMatchObject({
      outcome: 'unknown',
      delivery: 'unknown',
    });
    expect(sendsOf(w, 'wecom').length).toBe(before + 1);
  });
});

describe('WeCom revocation', () => {
  it('observes a disabled application at the credential check and refuses its callbacks', async () => {
    w.standIn.revoked.add('wecom');
    try {
      const t = await credentialTest(w, 'wecom');
      expect(t).toMatchObject({ outcome: 'rejected' });
      expect(t.overview.account?.status).toBe('unverified');
      await deliver(wecomText('/status', { msgId: '8001' })).expect(401);
    } finally {
      w.standIn.revoked.delete('wecom');
    }
    await w.connect('wecom');
  });

  it('stops at the local disconnect', async () => {
    const current = (await w.overview(w.dave, 'wecom')).bindings.find((b) => b.id === bindingId)!;
    await w.dave
      .post(
        `/v1/channel-bindings/${bindingId}/disconnect`,
        { expectedRevision: current.revision },
        w.h,
      )
      .expect(200);
    const before = sendsOf(w, 'wecom').length;
    await w.alice
      .post(`${w.base('wecom')}/tests`, { operation: 'text_delivery', bindingId }, w.h)
      .expect(404);
    expect(sendsOf(w, 'wecom').length).toBe(before);
  });
});
