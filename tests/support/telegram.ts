import { randomUUID } from 'node:crypto';
import {
  ChannelBinding,
  ChannelChallengeCreated,
  InvitationCreated,
  TelegramChannelSetup,
} from '@aicos/contracts';
import { startRustApi, type RustTestApi } from './native-api.js';
import { createTestDatabase, type TestDatabase } from './db.js';
import { createTenant, type ApiClient } from './api.js';
import { seedPortfolio, type Portfolio } from './catalog.js';
import { startTelegramStandIn, type TelegramStandIn } from './telegram-stand-in.js';

/** Stand-in credentials only (resolved through operator-shared env: references). */
export const BOT_TOKEN = '123456789:AAstandInTokenForTestsOnly_0123456';
export const OTHER_BOT_TOKEN = '987654321:AAanotherStandInTokenForTests_789';
export const WEBHOOK_SECRET = 'stand-in-webhook-secret-0123456789';
export const BOT = { id: 123456789, username: 'aicos_test_bot' };
export const APP_BASE = 'http://app.test';

export const telegramEnv = (standIn: TelegramStandIn, url = standIn.url) => ({
  TELEGRAM_BOT_API_URL: url,
  APP_BASE_URL: APP_BASE,
  SHARED_SECRET_REFS: 'env:TG_STANDIN_TOKEN,env:TG_STANDIN_OTHER,env:TG_STANDIN_WEBHOOK',
  TG_STANDIN_TOKEN: BOT_TOKEN,
  TG_STANDIN_OTHER: OTHER_BOT_TOKEN,
  TG_STANDIN_WEBHOOK: WEBHOOK_SECRET,
});

export interface TgUser {
  id: number;
  username: string;
}

/**
 * Cowork 20 test world (ADR-0232): a tenant whose owner (alice) configured the company's bot
 * against the local stand-in; dave and bob are members, carol an auditor. Telegram users are
 * plain numbers sent through the authenticated webhook, as Telegram would send them.
 */
export interface TelegramWorld {
  db: TestDatabase;
  api: RustTestApi;
  standIn: TelegramStandIn;
  alice: ApiClient;
  bob: ApiClient;
  carol: ApiClient;
  dave: ApiClient;
  p: Portfolio;
  tenant: string;
  h: Record<string, string>;
  ids: Record<string, string>;
  webhookPath: string;
  base: string;
  q: <T extends Record<string, unknown>>(text: string, values?: unknown[]) => Promise<T[]>;
  /** Next provider update id. */
  nextUpdate: () => number;
  /** A private-chat text message update from a Telegram user. */
  message: (
    from: TgUser,
    text: string,
    opts?: {
      chatId?: number;
      chatType?: string;
      date?: number;
      updateId?: number;
      isBot?: boolean;
    },
  ) => Record<string, unknown>;
  /** POST one update to the webhook with the given secret (default: the right one). */
  deliver: (
    update: Record<string, unknown>,
    secret?: string | null,
    path?: string,
  ) => ReturnType<ApiClient['post']>;
  setup: (who: ApiClient) => Promise<TelegramChannelSetup>;
  challenge: (
    who: ApiClient,
    commands?: string[],
    projectId?: string,
  ) => Promise<ChannelChallengeCreated>;
  /** Challenge → `/start <code>` from the Telegram user → confirm: an active binding. */
  bind: (who: ApiClient, tg: TgUser, commands?: string[]) => Promise<ChannelBinding>;
  close: () => Promise<void>;
}

export async function telegramWorld(slug: string): Promise<TelegramWorld> {
  const db = await createTestDatabase();
  const standIn = await startTelegramStandIn({
    [BOT_TOKEN]: BOT,
    [OTHER_BOT_TOKEN]: { id: 987654321, username: 'other_test_bot' },
  });
  const api = await startRustApi(db, {
    taskQueue: `${slug}-idle-${randomUUID()}`,
    env: telegramEnv(standIn),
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
  const ids: Record<string, string> = {};
  for (const [name, who] of Object.entries({ alice, bob, carol, dave }))
    ids[name] = (await who.get('/v1/me').expect(200)).body.id as string;
  const p = await seedPortfolio(alice, tenant);
  const base = `/v1/companies/${p.company}/channels/telegram`;
  const configured = TelegramChannelSetup.parse(
    (
      await alice
        .put(
          base,
          {
            tokenRef: 'env:TG_STANDIN_TOKEN',
            webhookSecretRef: 'env:TG_STANDIN_WEBHOOK',
            expectedVersion: 0,
          },
          h,
        )
        .expect(200)
    ).body,
  );
  if (configured.bot?.status !== 'verified') throw new Error('stand-in bot was not verified');
  const webhookPath = configured.bot.webhookPath!;
  let update = 1;
  const nextUpdate = () => update++;
  const message: TelegramWorld['message'] = (from, text, opts = {}) => ({
    update_id: opts.updateId ?? nextUpdate(),
    message: {
      message_id: Math.floor(Math.random() * 1e6),
      date: opts.date ?? Math.floor(Date.now() / 1000),
      chat: { id: opts.chatId ?? from.id, type: opts.chatType ?? 'private' },
      from: { id: from.id, is_bot: opts.isBot ?? false, username: from.username },
      text,
    },
  });
  const deliver: TelegramWorld['deliver'] = (u, secret = WEBHOOK_SECRET, path = webhookPath) =>
    api.anon.post(path, u, secret === null ? {} : { 'X-Telegram-Bot-Api-Secret-Token': secret });
  const setup = async (who: ApiClient) =>
    TelegramChannelSetup.parse((await who.get(base, h).expect(200)).body);
  const challenge: TelegramWorld['challenge'] = async (
    who,
    commands = ['status', 'draft'],
    projectId = p.commerceProject,
  ) =>
    ChannelChallengeCreated.parse(
      (await who.post(`${base}/challenges`, { projectId, commands }, h).expect(201)).body,
    );
  const bind: TelegramWorld['bind'] = async (who, tg, commands) => {
    const c = await challenge(who, commands);
    const r = await deliver(message(tg, c.startCommand)).expect(200);
    if (r.body.disposition !== 'challenge_claimed')
      throw new Error(`claim failed: ${JSON.stringify(r.body)}`);
    return ChannelBinding.parse(
      (
        await who
          .post(
            `/v1/channel-challenges/${c.id}/confirm`,
            { externalUserId: tg.id, chatId: tg.id },
            h,
          )
          .expect(201)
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
    ids,
    webhookPath,
    base,
    q: async (text, values = []) => (await db.su.query(text, values)).rows,
    nextUpdate,
    message,
    deliver,
    setup,
    challenge,
    bind,
    close: async () => {
      await api.close();
      await standIn.close();
      await db.drop();
    },
  };
}
