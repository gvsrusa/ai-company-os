import { createHmac, createPrivateKey, createPublicKey, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import {
  ChannelAdapterChallengeCreated,
  ChannelAdapterOverview,
  ChannelAdapterTest,
  ChannelProviderPairing,
  InvitationCreated,
  type ChannelAdapterProvider,
} from '@aicos/contracts';
import { startRustApi, type RustTestApi } from './native-api.js';
import { createTestDatabase, type TestDatabase } from './db.js';
import { createTenant, type ApiClient } from './api.js';
import { seedPortfolio, type Portfolio } from './catalog.js';

/** Deterministic Ed25519 signing key for the Discord stand-in. */
export const discordKey = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 9)]),
  format: 'der',
  type: 'pkcs8',
});

/**
 * Cowork 21 test support. No adapter is qualified, so tests never reach a provider: one loopback
 * stand-in answers the credential and text calls of Slack, Discord, WeCom, Lark and DingTalk for
 * the stand-in credentials below and records every send. Credentials are resolved through
 * operator-shared `env:` references, as for the Telegram stand-in.
 */
export const CREDS = {
  SLACK_BOT: 'xoxb-standin-0001-tests-only',
  SLACK_OTHER_BOT: 'xoxb-standin-0002-other-workspace',
  SLACK_SIGNING: 'standin-slack-signing-secret-0123',
  DISCORD_BOT: 'MTAstandin.Gtest.tokenForTestsOnly',
  DISCORD_PUBLIC: createPublicKey(discordKey)
    .export({ format: 'der', type: 'spki' })
    .subarray(-32)
    .toString('hex'),
  WECOM_CORP: 'wwstandin01',
  WECOM_AGENT: '1000002',
  /** Cowork 21b: another application of the same corporation. */
  WECOM_OTHER_AGENT: '1000009',
  WECOM_SECRET: 'standinwecomsecret',
  WECOM_CALLBACK: 'standincallbacktoken',
  WECOM_AES: 'jWmYm7qr5nMoAUwZRjGtBxmz3KA1tkAj3ykkR6q2B2C',
  LARK_APP: 'cli_standin01',
  LARK_SECRET: 'standin-lark-secret',
  LARK_VERIFY: 'standin-lark-verify',
  LARK_ENCRYPT: 'standin-lark-encrypt',
  DING_CLIENT: 'dingstandin01',
  DING_SECRET: 'standin-ding-secret',
  BAD: 'xoxb-standin-revoked-token',
} as const;

/** The `credentials` body of a PUT for each provider (all `env:` references). */
export const REFS: Record<Exclude<ChannelAdapterProvider, 'wechat'>, Record<string, string>> = {
  slack: { botToken: 'env:SLACK_BOT', signingSecret: 'env:SLACK_SIGNING' },
  discord: { botToken: 'env:DISCORD_BOT', publicKey: 'env:DISCORD_PUBLIC' },
  wecom: {
    corpId: 'env:WECOM_CORP',
    agentId: 'env:WECOM_AGENT',
    corpSecret: 'env:WECOM_SECRET',
    callbackToken: 'env:WECOM_CALLBACK',
    encodingAesKey: 'env:WECOM_AES',
  },
  lark: {
    appId: 'env:LARK_APP',
    appSecret: 'env:LARK_SECRET',
    verificationToken: 'env:LARK_VERIFY',
    encryptKey: 'env:LARK_ENCRYPT',
  },
  dingtalk: { clientId: 'env:DING_CLIENT', clientSecret: 'env:DING_SECRET' },
};

export const SLACK_TEAM = 'T0STANDIN';

export interface AdapterSend {
  provider: string;
  path: string;
  body: Record<string, unknown>;
}

/**
 * Cowork 21b: how the stand-in answers the next send of a provider. `ambiguous` records the
 * send and drops the connection before answering, so its outcome is unknown.
 */
export type StandInBehavior = 'rate_limited' | 'ambiguous' | 'refused';

export interface AdapterStandIn {
  url: string;
  sends: AdapterSend[];
  /** Queue one behavior for the next send of a provider. */
  script(provider: 'slack' | 'discord' | 'wecom', behavior: StandInBehavior): void;
  /** Providers whose installed credentials the provider has revoked. */
  revoked: Set<string>;
  close(): Promise<void>;
}

export async function startAdapterStandIn(): Promise<AdapterStandIn> {
  const sends: AdapterSend[] = [];
  const queued = new Map<string, StandInBehavior[]>();
  const revoked = new Set<string>();
  const next = (provider: string) => queued.get(provider)?.shift();
  let n = 100;
  const reply = (res: ServerResponse, status: number, body: unknown, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const drop = (res: ServerResponse) => res.socket?.destroy();
  const read = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    return (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
  };
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://stand-in');
      const auth = String(req.headers.authorization ?? '');
      const body = req.method === 'POST' ? await read(req) : {};
      // Cowork 21b: Discord channel sends (snowflake channel IDs only).
      const discordSend = /^\/api\/v10\/channels\/(\d{1,20})\/messages$/.exec(url.pathname);
      if (discordSend) {
        if (auth !== `Bot ${CREDS.DISCORD_BOT}` || revoked.has('discord'))
          return reply(res, 401, { message: '401: Unauthorized', code: 0 });
        sends.push({ provider: 'discord', path: url.pathname, body });
        switch (next('discord')) {
          case 'rate_limited':
            return reply(res, 429, { message: 'You are being rate limited.', retry_after: 1.5 });
          case 'ambiguous':
            return drop(res);
          case 'refused':
            return reply(res, 403, { message: 'Cannot send messages to this user', code: 50007 });
          default:
            return reply(res, 200, { id: String(++n), channel_id: discordSend[1] });
        }
      }
      switch (url.pathname) {
        case '/api/auth.test':
          if (revoked.has('slack')) return reply(res, 200, { ok: false, error: 'token_revoked' });
          if (auth === `Bearer ${CREDS.SLACK_BOT}`)
            return reply(res, 200, {
              ok: true,
              team_id: SLACK_TEAM,
              team: 'Stand-in',
              user_id: 'UBOT',
            });
          if (auth === `Bearer ${CREDS.SLACK_OTHER_BOT}`)
            return reply(res, 200, {
              ok: true,
              team_id: 'T0OTHER',
              team: 'Other',
              user_id: 'UBOT2',
            });
          return reply(res, 200, { ok: false, error: 'invalid_auth' });
        case '/api/chat.postMessage':
          if (auth !== `Bearer ${CREDS.SLACK_BOT}` || revoked.has('slack'))
            return reply(res, 200, { ok: false, error: 'invalid_auth' });
          sends.push({ provider: 'slack', path: url.pathname, body });
          switch (next('slack')) {
            case 'rate_limited':
              return reply(res, 429, { ok: false, error: 'ratelimited' }, { 'retry-after': '7' });
            case 'ambiguous':
              return drop(res);
            case 'refused':
              return reply(res, 200, { ok: false, error: 'channel_not_found' });
            default:
              return reply(res, 200, { ok: true, channel: body.channel, ts: `${++n}.0001` });
          }
        case '/api/v10/users/@me':
          if (auth === `Bot ${CREDS.DISCORD_BOT}` && !revoked.has('discord'))
            return reply(res, 200, { id: '424242', username: 'standin', bot: true });
          return reply(res, 401, { message: '401: Unauthorized' });
        case '/cgi-bin/gettoken':
          if (revoked.has('wecom'))
            return reply(res, 200, { errcode: 40001, errmsg: 'invalid credential' });
          return url.searchParams.get('corpid') === CREDS.WECOM_CORP &&
            url.searchParams.get('corpsecret') === CREDS.WECOM_SECRET
            ? reply(res, 200, { errcode: 0, access_token: 'wecomtoken', expires_in: 7200 })
            : reply(res, 200, { errcode: 40013, errmsg: 'invalid corpid' });
        case '/cgi-bin/agent/get':
          // The stand-in corporation has one application, 1000002.
          return url.searchParams.get('access_token') === 'wecomtoken' &&
            url.searchParams.get('agentid') === '1000002'
            ? reply(res, 200, { errcode: 0, agentid: 1000002, name: 'Stand-in app' })
            : reply(res, 200, {
                errcode: 60011,
                errmsg: 'no privilege to access/modify contact/party/agent',
              });
        case '/cgi-bin/message/send': {
          if (url.searchParams.get('access_token') !== 'wecomtoken')
            return reply(res, 200, { errcode: 40014, errmsg: 'invalid access_token' });
          sends.push({ provider: 'wecom', path: url.pathname, body });
          switch (next('wecom')) {
            case 'rate_limited':
              return reply(res, 200, { errcode: 45009, errmsg: 'api freq out of limit' });
            case 'ambiguous':
              return drop(res);
            case 'refused':
              // The member left the corporation: WeCom names them as an invalid user.
              return reply(res, 200, {
                errcode: 0,
                errmsg: 'ok',
                invaliduser: String(body.touser ?? ''),
                msgid: `m${++n}`,
              });
            default:
              return reply(res, 200, {
                errcode: 0,
                errmsg: 'ok',
                invaliduser: '',
                msgid: `m${++n}`,
              });
          }
        }
        case '/open-apis/auth/v3/tenant_access_token/internal':
          return body.app_id === CREDS.LARK_APP && body.app_secret === CREDS.LARK_SECRET
            ? reply(res, 200, { code: 0, tenant_access_token: 't-standin', expire: 7200 })
            : reply(res, 200, { code: 10014, msg: 'app secret invalid' });
        case '/open-apis/bot/v3/info':
          return reply(res, 200, { code: 0, bot: { open_id: 'ou_bot', app_name: 'Stand-in' } });
        case '/v1.0/oauth2/accessToken':
          return body.appKey === CREDS.DING_CLIENT && body.appSecret === CREDS.DING_SECRET
            ? reply(res, 200, { accessToken: 'ding-token', expireIn: 7200 })
            : reply(res, 400, { code: 'invalidClientSecret' });
        default:
          return reply(res, 404, { error: 'not found' });
      }
    })();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    sends,
    script: (provider, behavior) =>
      queued.set(provider, [...(queued.get(provider) ?? []), behavior]),
    revoked,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}

export interface AdapterWorld {
  db: TestDatabase;
  api: RustTestApi;
  standIn: AdapterStandIn;
  alice: ApiClient;
  bob: ApiClient;
  carol: ApiClient;
  dave: ApiClient;
  p: Portfolio;
  tenant: string;
  h: Record<string, string>;
  base: (provider: string, company?: string) => string;
  q: <T extends Record<string, unknown>>(text: string, values?: unknown[]) => Promise<T[]>;
  overview: (who: ApiClient, provider: string) => Promise<ChannelAdapterOverview>;
  /** Save a provider's references (as alice) and run its credential check. */
  connect: (provider: Exclude<ChannelAdapterProvider, 'wechat'>) => Promise<ChannelAdapterTest>;
  close: () => Promise<void>;
}

export const adapterEnv = (standIn: AdapterStandIn) => ({
  SLACK_API_URL: standIn.url,
  DISCORD_API_URL: standIn.url,
  WECOM_API_URL: standIn.url,
  LARK_API_URL: standIn.url,
  DINGTALK_API_URL: standIn.url,
  SHARED_SECRET_REFS: Object.keys(CREDS)
    .map((k) => `env:${k}`)
    .join(','),
  ...CREDS,
});

/**
 * A tenant whose owner is alice; dave and bob are members, carol an auditor. Nothing is
 * configured: each test saves the provider account it needs.
 */
export async function adapterWorld(slug: string): Promise<AdapterWorld> {
  const db = await createTestDatabase();
  const standIn = await startAdapterStandIn();
  const api = await startRustApi(db, {
    taskQueue: `${slug}-idle-${randomUUID()}`,
    env: adapterEnv(standIn),
  });
  const alice = await api.as('alice@alpha.test');
  const bob = await api.as('bob@beta.test');
  const carol = await api.as('carol@alpha.test');
  const dave = await api.as('dave@alpha.test');
  const tenant = await createTenant(alice, slug);
  const h = { 'X-Tenant-Id': tenant };
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
    [bob, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  const p = await seedPortfolio(alice, tenant);
  const base = (provider: string, company = p.company) =>
    `/v1/companies/${company}/channels/${provider}`;
  const overview = async (who: ApiClient, provider: string) =>
    ChannelAdapterOverview.parse((await who.get(base(provider), h).expect(200)).body);
  const connect: AdapterWorld['connect'] = async (provider) => {
    const current = await overview(alice, provider);
    await alice
      .put(
        base(provider),
        { credentials: REFS[provider], expectedVersion: current.account?.version ?? 0 },
        h,
      )
      .expect(200);
    return ChannelAdapterTest.parse(
      (
        await alice
          .post(`${base(provider)}/tests`, { operation: 'credential_check' }, h)
          .expect(200)
      ).body,
    );
  };
  return {
    db,
    api,
    standIn,
    alice,
    bob,
    carol,
    dave,
    p,
    tenant,
    h,
    base,
    q: async (text, values = []) => (await db.su.query(text, values)).rows,
    overview,
    connect,
    close: async () => {
      await api.close();
      await standIn.close();
      await db.drop();
    },
  };
}

/** Slack's request signature for a body at a timestamp (seconds). */
export function slackHeaders(
  raw: string,
  ts = Math.floor(Date.now() / 1000),
  secret: string = CREDS.SLACK_SIGNING,
) {
  const sig = createHmac('sha256', secret).update(`v0:${ts}:${raw}`).digest('hex');
  return {
    'content-type': 'application/json',
    'x-slack-request-timestamp': String(ts),
    'x-slack-signature': `v0=${sig}`,
  };
}

/**
 * Slice 21 follow-up: `who` creates a Slack pairing code and a signed direct message from `user`
 * in `channel` claims it through the migrated ingress. Returns the code and `who`'s review.
 */
export async function claimSlack(
  w: AdapterWorld,
  who: ApiClient,
  opts: { user: string; channel: string; commands?: ('status' | 'draft' | 'file')[] },
): Promise<{ code: ChannelAdapterChallengeCreated; review: ChannelProviderPairing }> {
  const code = ChannelAdapterChallengeCreated.parse(
    (
      await who
        .post(
          `${w.base('slack')}/challenges`,
          { projectId: w.p.commerceProject, commands: opts.commands ?? ['status'] },
          w.h,
        )
        .expect(201)
    ).body,
  );
  const path = (await w.overview(w.alice, 'slack')).account!.ingressPath!;
  const raw = slackMessage(code.pairText, { user: opts.user, channel: opts.channel });
  await w.api.anon.post(path, raw, slackHeaders(raw)).expect(200);
  const review = ChannelProviderPairing.parse(
    (await who.get(`/v1/channel-challenges/${code.id}`, w.h).expect(200)).body,
  );
  return { code, review };
}

/** A Slack Events API direct message. */
export function slackMessage(
  text: string,
  opts: { eventId?: string; user?: string; channel?: string; team?: string; im?: boolean } = {},
) {
  return JSON.stringify({
    type: 'event_callback',
    team_id: opts.team ?? SLACK_TEAM,
    event_id: opts.eventId ?? `Ev${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    event_time: Math.floor(Date.now() / 1000),
    event: {
      type: 'message',
      channel_type: opts.im === false ? 'channel' : 'im',
      user: opts.user ?? 'U0EVE',
      channel: opts.channel ?? 'D0EVE',
      text,
    },
  });
}
