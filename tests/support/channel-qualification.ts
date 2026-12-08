import {
  createCipheriv,
  createHash,
  createPrivateKey,
  randomBytes,
  randomUUID,
  sign,
} from 'node:crypto';
import {
  ChannelAdapterChallengeCreated,
  ChannelAdapterTest,
  ChannelProviderBinding,
  ChannelProviderPairing,
  type ChannelAdapterProvider,
} from '@aicos/contracts';
import type { ApiClient } from './api.js';
import { CREDS, type AdapterWorld } from './channel-adapters.js';

/**
 * Cowork 21b qualification suite support: provider-correct signing and encryption for the
 * loopback suites (Discord Ed25519 interactions, WeCom encrypted callbacks), the human pairing
 * journey through the migrated 0244 path, and test sends. Nothing here reaches a provider, and
 * no result of these suites qualifies a live operation.
 */
type Provider = Exclude<ChannelAdapterProvider, 'wechat' | 'lark' | 'dingtalk'>;

/** The Ed25519 key whose public half is `CREDS.DISCORD_PUBLIC` (seed 0x09 × 32). */
const discordKey = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 9)]),
  format: 'der',
  type: 'pkcs8',
});

export const DISCORD_APP = '424242';

/** Discord's interaction signature headers for a body at a timestamp (seconds). */
export function discordHeaders(raw: string, ts = Math.floor(Date.now() / 1000), key = discordKey) {
  return {
    'content-type': 'application/json',
    'x-signature-timestamp': String(ts),
    'x-signature-ed25519': sign(null, Buffer.from(`${ts}${raw}`), key).toString('hex'),
  };
}

/** Another application's key: signatures from it never verify. */
export const otherDiscordKey = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 7)]),
  format: 'der',
  type: 'pkcs8',
});

/** A slash-command interaction (`/pair code:<code>`, `/status`, …). */
export function discordCommand(
  name: string,
  opts: {
    value?: string;
    id?: string;
    user?: string;
    channel?: string;
    guild?: string;
    context?: number;
    app?: string;
    bot?: boolean;
  } = {},
) {
  const user = { id: opts.user ?? '770000000000000001', bot: opts.bot ?? false };
  return JSON.stringify({
    type: 2,
    id: opts.id ?? String(BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000))),
    application_id: opts.app ?? DISCORD_APP,
    channel_id: opts.channel ?? '880000000000000001',
    context: opts.context ?? (opts.guild ? 0 : 1),
    ...(opts.guild ? { guild_id: opts.guild, member: { user } } : { user }),
    data: {
      name,
      options: opts.value === undefined ? [] : [{ name: 'code', type: 3, value: opts.value }],
    },
  });
}

// ------------------------------------------------------------------ WeCom

/** WeCom's message encryption (AES-256-CBC, IV = key[0..16], PKCS#7 to 32 bytes). */
export function wecomEncrypt(
  message: string,
  receiver: string = CREDS.WECOM_CORP,
  aes = CREDS.WECOM_AES,
) {
  const key = Buffer.from(`${aes}=`, 'base64');
  const msg = Buffer.from(message, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(msg.length);
  let plain = Buffer.concat([randomBytes(16), len, msg, Buffer.from(receiver, 'utf8')]);
  const pad = 32 - (plain.length % 32);
  plain = Buffer.concat([plain, Buffer.alloc(pad, pad)]);
  const c = createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  c.setAutoPadding(false);
  return Buffer.concat([c.update(plain), c.final()]).toString('base64');
}

export function wecomSignature(token: string, ts: string, nonce: string, encrypted: string) {
  return createHash('sha1').update([token, ts, nonce, encrypted].sort().join('')).digest('hex');
}

/** A text message from a corporate member to an application, as WeCom encrypts and signs it. */
export function wecomText(
  text: string,
  opts: {
    member?: string;
    agent?: string;
    msgId?: string;
    corp?: string;
    receiver?: string;
    createTime?: number;
    ts?: number;
    token?: string;
  } = {},
) {
  const now = Math.floor(Date.now() / 1000);
  const corp = opts.corp ?? CREDS.WECOM_CORP;
  const inner =
    `<xml><ToUserName><![CDATA[${corp}]]></ToUserName>` +
    `<FromUserName><![CDATA[${opts.member ?? 'zhangsan'}]]></FromUserName>` +
    `<CreateTime>${opts.createTime ?? now}</CreateTime><MsgType><![CDATA[text]]></MsgType>` +
    `<Content><![CDATA[${text}]]></Content><MsgId>${opts.msgId ?? String(Date.now()) + String(Math.floor(Math.random() * 1e6))}</MsgId>` +
    `<AgentID>${opts.agent ?? CREDS.WECOM_AGENT}</AgentID></xml>`;
  const encrypted = wecomEncrypt(inner, opts.receiver ?? corp);
  const ts = String(opts.ts ?? now);
  const nonce = randomUUID().slice(0, 8);
  const sig = wecomSignature(opts.token ?? CREDS.WECOM_CALLBACK, ts, nonce, encrypted);
  return {
    query: `?msg_signature=${sig}&timestamp=${ts}&nonce=${nonce}`,
    body:
      `<xml><ToUserName><![CDATA[${corp}]]></ToUserName><AgentID><![CDATA[${opts.agent ?? CREDS.WECOM_AGENT}]]></AgentID>` +
      `<Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`,
    headers: { 'content-type': 'text/xml' },
  };
}

/** WeCom's URL verification query for an echo string. */
export function wecomVerifyQuery(echo: string, opts: { receiver?: string; ts?: number } = {}) {
  const encrypted = wecomEncrypt(echo, opts.receiver ?? CREDS.WECOM_CORP);
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
  const sig = wecomSignature(CREDS.WECOM_CALLBACK, ts, 'n0nce', encrypted);
  return `?msg_signature=${sig}&timestamp=${ts}&nonce=n0nce&echostr=${encodeURIComponent(encrypted)}`;
}

// ------------------------------------------------------------------ journeys

/** `who` opens a pairing code on `provider`; returns it. */
export async function openCode(w: AdapterWorld, who: ApiClient, provider: Provider) {
  return ChannelAdapterChallengeCreated.parse(
    (
      await who
        .post(
          `${w.base(provider)}/challenges`,
          { projectId: w.p.commerceProject, commands: ['status'] },
          w.h,
        )
        .expect(201)
    ).body,
  );
}

/** The person reviews the claimed challenge and approves exactly that review. */
export async function approveClaim(w: AdapterWorld, who: ApiClient, challengeId: string) {
  const review = ChannelProviderPairing.parse(
    (await who.get(`/v1/channel-challenges/${challengeId}`, w.h).expect(200)).body,
  );
  if (!review.approval) throw new Error(`challenge ${challengeId} is not awaiting your approval`);
  const binding = ChannelProviderBinding.parse(
    (
      await who
        .post(`/v1/channel-pairings/${challengeId}/approve`, review.approval, w.h)
        .expect(201)
    ).body,
  );
  return { review, binding };
}

/** An owner's text-delivery test to a binding. */
export async function textTest(
  w: AdapterWorld,
  provider: Provider,
  bindingId: string,
  extra: Record<string, unknown> = {},
  who: ApiClient = w.alice,
) {
  return ChannelAdapterTest.parse(
    (
      await who
        .post(`${w.base(provider)}/tests`, { operation: 'text_delivery', bindingId, ...extra }, w.h)
        .expect(200)
    ).body,
  );
}

export async function credentialTest(w: AdapterWorld, provider: Provider) {
  return ChannelAdapterTest.parse(
    (
      await w.alice
        .post(`${w.base(provider)}/tests`, { operation: 'credential_check' }, w.h)
        .expect(200)
    ).body,
  );
}

/** Content-free receipt dispositions by provider event ID. */
export async function dispositions(w: AdapterWorld, events: string[]) {
  const rows = await w.q<{ external_event_id: string; disposition: string }>(
    `SELECT external_event_id, disposition FROM channel_inbound_receipts WHERE external_event_id = ANY($1)`,
    [events],
  );
  return Object.fromEntries(rows.map((r) => [r.external_event_id, r.disposition]));
}

/** Sends the stand-in recorded for one provider. */
export const sendsOf = (w: AdapterWorld, provider: Provider) =>
  w.standIn.sends.filter((s) => s.provider === provider);
