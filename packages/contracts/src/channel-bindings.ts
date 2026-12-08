import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * Cowork 20 (docs/design/cowork/BATCH4.md §20, ADR-0232): bind one Telegram chat to one verified
 * person, conversation, company, project and command scope.
 *
 * Two separate flows:
 * - A **chat binding** challenge: one-use, ten minutes, started by a signed-in person in web,
 *   claimed from a private chat with the company's verified bot (`/start <code>`), then confirmed
 *   by the same person in web. Only its hash is stored.
 * - A **web sign-in handoff**: a short-lived opaque nonce with an approved local return path,
 *   shown as a QR code and a link. It grants nothing: redeeming needs ordinary sign-in as the
 *   same person, and the destination page checks access itself. Refreshing replaces it.
 *
 * The Telegram adapter is **not yet qualified**: deployments without a qualified adapter keep the
 * bot unverified and never send to Telegram.
 */

/** Minutes a chat binding challenge stays open. */
export const CHANNEL_CHALLENGE_MINUTES = 10;
/** Seconds a web sign-in handoff stays redeemable. */
export const CHANNEL_HANDOFF_SECONDS = 120;
/** Most attempts one delivery listing returns (newest first). */
export const CHANNEL_DELIVERY_PAGE = 50;

export const ChannelCommand = z.enum(['status', 'draft', 'file']);
export type ChannelCommand = z.infer<typeof ChannelCommand>;

/** A Telegram numeric id (user or chat; chats of groups are negative). */
const TelegramId = z.number().int().min(-1e15).max(1e15);

/** A secret-store reference: `vault:NAME` or `env:NAME`. Never the secret itself. */
export const SecretReference = z
  .string()
  .regex(/^(vault|env):[A-Za-z0-9_.-]{1,128}$/, 'vault:NAME or env:NAME');

/** `PUT /v1/companies/{companyId}/channels/telegram` (owners and admins). */
export const TelegramBotConfigure = z
  .object({
    tokenRef: SecretReference,
    webhookSecretRef: SecretReference,
    /** The bot's current version; 0 creates it. */
    expectedVersion: z.number().int().min(0),
  })
  .strict()
  .refine((v) => v.tokenRef !== v.webhookSecretRef, {
    path: ['webhookSecretRef'],
    message: 'The webhook secret must differ from the bot token',
  });
export type TelegramBotConfigure = z.infer<typeof TelegramBotConfigure>;

export const TelegramBotNote = z.enum([
  'adapter_not_qualified',
  'credential_unavailable',
  'token_rejected',
  'provider_unavailable',
]);

export const TelegramBot = z
  .object({
    id: Uuid,
    status: z.enum(['unverified', 'verified']),
    verificationNote: TelegramBotNote.nullable(),
    username: z.string().nullable(),
    botUserId: TelegramId.nullable(),
    verifiedAt: Timestamp.nullable(),
    version: z.number().int().min(1),
    /** Owners and admins only. */
    tokenRef: z.string().nullable(),
    webhookSecretRef: z.string().nullable(),
    webhookPath: z.string().nullable(),
  })
  .strict();
export type TelegramBot = z.infer<typeof TelegramBot>;

export const ChannelChallengeState = z.enum([
  'pending',
  'claimed',
  'confirmed',
  'superseded',
  'expired',
]);

/** A chat binding challenge as its person sees it (never the code, after creation). */
export const ChannelChallenge = z
  .object({
    id: Uuid,
    purpose: z.literal('chat_binding'),
    projectId: Uuid,
    commands: z.array(ChannelCommand).min(1).max(3),
    state: ChannelChallengeState,
    expiresAt: Timestamp,
    /** The verified external user and chat that claimed it. */
    claimed: z
      .object({
        externalUserId: TelegramId,
        chatId: TelegramId,
        display: z.string().nullable(),
        claimedAt: Timestamp,
      })
      .strict()
      .nullable(),
    bindingId: Uuid.nullable(),
  })
  .strict();
export type ChannelChallenge = z.infer<typeof ChannelChallenge>;

/** `POST /v1/companies/{companyId}/channels/telegram/challenges`. */
export const ChannelChallengeCreate = z
  .object({
    projectId: Uuid,
    commands: z
      .array(ChannelCommand)
      .min(1)
      .max(3)
      .refine((c) => new Set(c).size === c.length, 'Commands must be distinct'),
  })
  .strict();
export type ChannelChallengeCreate = z.infer<typeof ChannelChallengeCreate>;

/** The challenge with its one-time code (returned once, at creation). */
export const ChannelChallengeCreated = ChannelChallenge.extend({
  code: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
  startCommand: z.string(),
  deepLink: z.url(),
  botUsername: z.string(),
}).strict();
export type ChannelChallengeCreated = z.infer<typeof ChannelChallengeCreated>;

/** `POST /v1/channel-challenges/{challengeId}/confirm`: the identity the person reviewed. */
export const ChannelChallengeConfirm = z
  .object({ externalUserId: TelegramId, chatId: TelegramId })
  .strict();
export type ChannelChallengeConfirm = z.infer<typeof ChannelChallengeConfirm>;

export const ChannelDeliveryCounts = z
  .object({
    delivered: z.number().int().min(0),
    pending: z.number().int().min(0),
    unknown: z.number().int().min(0),
    rejected: z.number().int().min(0),
    fenced: z.number().int().min(0),
    inFlightAtDisconnect: z.number().int().min(0),
  })
  .strict();

export const ChannelBinding = z
  .object({
    id: Uuid,
    provider: z.literal('telegram'),
    companyId: Uuid,
    projectId: Uuid,
    projectName: z.string().nullable(),
    person: z.object({ id: Uuid, displayName: z.string().nullable() }).strict(),
    external: z
      .object({ userId: TelegramId, chatId: TelegramId, display: z.string().nullable() })
      .strict(),
    commands: z.array(ChannelCommand).min(1).max(3),
    status: z.enum(['active', 'disconnected']),
    revision: z.number().int().min(1),
    createdAt: Timestamp,
    disconnectedAt: Timestamp.nullable(),
    deliveries: ChannelDeliveryCounts,
    viewer: z.object({ isPerson: z.boolean(), canDisconnect: z.boolean() }).strict(),
  })
  .strict();
export type ChannelBinding = z.infer<typeof ChannelBinding>;

/**
 * Slice 21 follow-up (ADR-0241 amendment, ADR-0232): pairing for the providers other than
 * Telegram. Their IDs are opaque, account-scoped text; a person reviews and confirms the opaque
 * **references** the authenticated provider callback recorded for the claim, never IDs typed by
 * hand.
 */
const OtherProvider = z.enum(['slack', 'discord', 'wecom', 'lark', 'dingtalk', 'wechat']);
/** An opaque provider-scoped ID (as the provider sent it). */
const OpaqueId = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => !/\p{Cc}/u.test(s), 'No control characters');

/** The account-scoped actor and conversation a claim or binding names. */
export const ChannelProviderIdentity = z
  .object({
    /** Opaque references (what a confirmation echoes back). */
    actorRef: Uuid,
    conversationRef: Uuid,
    /** The provider's own IDs, for review only. */
    actorId: OpaqueId.nullable(),
    conversationId: OpaqueId.nullable(),
    display: z.string().max(160).nullable(),
  })
  .strict();
export type ChannelProviderIdentity = z.infer<typeof ChannelProviderIdentity>;

/** A binding of a non-Telegram provider account. */
export const ChannelProviderBinding = z
  .object({
    id: Uuid,
    provider: OtherProvider,
    accountId: Uuid,
    companyId: Uuid,
    projectId: Uuid,
    projectName: z.string().nullable(),
    person: z.object({ id: Uuid, displayName: z.string().nullable() }).strict(),
    external: ChannelProviderIdentity,
    commands: z.array(ChannelCommand).min(1).max(3),
    status: z.enum(['active', 'disconnected']),
    revision: z.number().int().min(1),
    createdAt: Timestamp,
    disconnectedAt: Timestamp.nullable(),
    deliveries: ChannelDeliveryCounts,
    viewer: z.object({ isPerson: z.boolean(), canDisconnect: z.boolean() }).strict(),
  })
  .strict();
export type ChannelProviderBinding = z.infer<typeof ChannelProviderBinding>;

/** A binding of any provider: Telegram keeps its numeric shape. */
export const AnyChannelBinding = z.union([ChannelBinding, ChannelProviderBinding]);
export type AnyChannelBinding = z.infer<typeof AnyChannelBinding>;

/**
 * Approving a non-Telegram claim: exactly the tuple the person reviewed. The API derives scope
 * and destination from the locked challenge and account and refuses any difference.
 */
export const ChannelProviderApproval = z
  .object({
    provider: OtherProvider,
    accountId: Uuid,
    accountVersion: z.number().int().min(1),
    actorRef: Uuid,
    conversationRef: Uuid,
    projectId: Uuid,
    commands: z.array(ChannelCommand).min(1).max(3),
    expiresAt: Timestamp,
  })
  .strict();
export type ChannelProviderApproval = z.infer<typeof ChannelProviderApproval>;

/** Either confirmation body: Telegram's numeric IDs, or another provider's reviewed tuple. */
export const ChannelBindingConfirm = z.union([ChannelChallengeConfirm, ChannelProviderApproval]);
export type ChannelBindingConfirm = z.infer<typeof ChannelBindingConfirm>;

/** One immutable pairing receipt (approve, reject or remove), content-free. */
export const ChannelPairingReceipt = z
  .object({
    id: Uuid,
    decision: z.enum(['approved', 'rejected', 'removed']),
    provider: z.enum(['telegram', ...OtherProvider.options]),
    accountId: Uuid,
    actorRef: Uuid.nullable(),
    conversationRef: Uuid.nullable(),
    bindingId: Uuid.nullable(),
    bindingRevision: z.number().int().min(1).nullable(),
    decidedBy: z.object({ id: Uuid, displayName: z.string().nullable() }).strict(),
    decidedAt: Timestamp,
  })
  .strict();
export type ChannelPairingReceipt = z.infer<typeof ChannelPairingReceipt>;

/** A non-Telegram pairing request as its person (or an owner/admin) reviews it. */
export const ChannelProviderPairing = z
  .object({
    id: Uuid,
    provider: OtherProvider,
    state: z.enum(['pending', 'claimed', 'confirmed', 'superseded', 'rejected', 'expired']),
    account: z
      .object({
        id: Uuid,
        version: z.number().int().min(1),
        status: z.enum(['unverified', 'verified']),
        externalAccountId: OpaqueId.nullable(),
        displayName: z.string().max(160).nullable(),
      })
      .strict(),
    requester: z
      .object({ id: Uuid, displayName: z.string().nullable(), isYou: z.boolean() })
      .strict(),
    projectId: Uuid,
    projectName: z.string().nullable(),
    commands: z.array(ChannelCommand).min(1).max(3),
    createdAt: Timestamp,
    expiresAt: Timestamp,
    /** The verified actor and conversation that used the code (from the provider callback). */
    claimed: ChannelProviderIdentity.extend({ claimedAt: Timestamp }).strict().nullable(),
    binding: z
      .object({
        id: Uuid,
        status: z.enum(['active', 'disconnected']),
        revision: z.number().int().min(1),
      })
      .strict()
      .nullable(),
    /** The exact body approving sends: only for the initiating person while the claim is open. */
    approval: ChannelProviderApproval.nullable(),
    receipts: z.array(ChannelPairingReceipt),
    viewer: z.object({ canApprove: z.boolean(), canReject: z.boolean() }).strict(),
  })
  .strict();
export type ChannelProviderPairing = z.infer<typeof ChannelProviderPairing>;

/** `GET /v1/channel-challenges/{challengeId}`: Telegram's shape, or another provider's review. */
export const ChannelChallengeView = z.union([ChannelChallenge, ChannelProviderPairing]);
export type ChannelChallengeView = z.infer<typeof ChannelChallengeView>;

/** `GET /v1/companies/{companyId}/channels/telegram`. */
export const TelegramChannelSetup = z
  .object({
    companyId: Uuid,
    adapter: z
      .object({
        provider: z.literal('telegram'),
        qualification: z.literal('not_yet_qualified'),
        /** Whether this deployment has an adapter destination it may use (a local stand-in). */
        available: z.boolean(),
      })
      .strict(),
    bot: TelegramBot.nullable(),
    /** The caller's open challenge, if any. */
    challenge: ChannelChallenge.nullable(),
    /** The caller's bindings; owners and admins see the company's. */
    bindings: z.array(ChannelBinding),
    viewer: z
      .object({ canConfigure: z.boolean(), canBind: z.boolean(), seesAllBindings: z.boolean() })
      .strict(),
  })
  .strict();
export type TelegramChannelSetup = z.infer<typeof TelegramChannelSetup>;

/** `POST /v1/channel-bindings/{bindingId}/disconnect`. */
export const ChannelBindingDisconnect = z
  .object({ expectedRevision: z.number().int().min(1) })
  .strict();
export type ChannelBindingDisconnect = z.infer<typeof ChannelBindingDisconnect>;

export const ChannelBindingDisconnected = z
  .object({
    binding: AnyChannelBinding,
    /** Queued sends stopped before sending. */
    fenced: z.number().int().min(0),
    /** Sends already handed to the provider; their outcome is recorded as it arrives. */
    inFlight: z.number().int().min(0),
    /** Messages Telegram confirmed: those copies stay in the chat. */
    remainWithProvider: z.number().int().min(0),
  })
  .strict();
export type ChannelBindingDisconnected = z.infer<typeof ChannelBindingDisconnected>;

export const ChannelDeliveryState = z.enum([
  'queued',
  'sending',
  'delivered',
  'rejected',
  'unknown',
  'fenced',
]);

/** One outbound attempt, sanitized: never the message text. */
export const ChannelDeliveryAttempt = z
  .object({
    id: Uuid,
    purpose: z.enum(['challenge_reply', 'status', 'draft', 'notice', 'file_request']),
    state: ChannelDeliveryState,
    attemptCount: z.number().int().min(0),
    providerMessageId: z.number().int().nullable(),
    providerStatus: z.number().int().nullable(),
    reason: z.string().nullable(),
    inFlightAtDisconnect: z.boolean(),
    /** The authorized record the message linked to (sign-in required to open it). */
    recordPath: z.string().nullable(),
    notBefore: Timestamp.nullable(),
    createdAt: Timestamp,
    finishedAt: Timestamp.nullable(),
  })
  .strict();
export type ChannelDeliveryAttempt = z.infer<typeof ChannelDeliveryAttempt>;

/** `GET /v1/channel-bindings/{bindingId}/deliveries`. */
export const ChannelDeliveryList = z
  .object({
    binding: AnyChannelBinding,
    items: z.array(ChannelDeliveryAttempt),
    limit: z.number().int().min(1),
  })
  .strict();
export type ChannelDeliveryList = z.infer<typeof ChannelDeliveryList>;

/** `POST /v1/companies/{companyId}/channels/telegram/deliveries/retry`: one delivery pass. */
export const ChannelDeliveryPass = z
  .object({
    delivered: z.number().int().min(0),
    rateLimited: z.number().int().min(0),
    rejected: z.number().int().min(0),
    unknown: z.number().int().min(0),
    fenced: z.number().int().min(0),
    notSent: z.number().int().min(0),
    heldBecause: z
      .enum(['rate_limited', 'adapter_not_qualified', 'credential_unavailable'])
      .nullable(),
  })
  .strict();
export type ChannelDeliveryPass = z.infer<typeof ChannelDeliveryPass>;

/** `GET /v1/channel-drafts/{draftId}`: editable work prepared from a chat, for its person. */
export const ChannelDraft = z
  .object({
    id: Uuid,
    companyId: Uuid,
    projectId: Uuid,
    projectName: z.string(),
    intent: z.string().min(1).max(4000),
    createdAt: Timestamp,
    binding: z.object({ id: Uuid, status: z.enum(['active', 'disconnected']) }).strict(),
    viewer: z.object({ canCompose: z.boolean() }).strict(),
  })
  .strict();
export type ChannelDraft = z.infer<typeof ChannelDraft>;

/** An approved local return path: a page of this organization, plain path segments only. */
export const ChannelReturnPath = z
  .string()
  .max(300)
  .regex(/^\/t\/[0-9a-f-]{36}(\/[A-Za-z0-9_-]+)*$/, 'A page of this organization');

/** `POST /v1/companies/{companyId}/channels/handoffs`. */
export const ChannelHandoffCreate = z.object({ returnPath: ChannelReturnPath }).strict();
export type ChannelHandoffCreate = z.infer<typeof ChannelHandoffCreate>;

export const ChannelHandoff = z
  .object({
    id: Uuid,
    nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    /** The web path that redeems it (sign-in required). */
    path: z.string(),
    returnPath: ChannelReturnPath,
    expiresAt: Timestamp,
  })
  .strict();
export type ChannelHandoff = z.infer<typeof ChannelHandoff>;

/** `POST /v1/channel-handoffs/redeem`. */
export const ChannelHandoffRedeem = z
  .object({ nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/) })
  .strict();
export type ChannelHandoffRedeem = z.infer<typeof ChannelHandoffRedeem>;

export const ChannelHandoffRedeemed = z.object({ returnPath: ChannelReturnPath }).strict();
export type ChannelHandoffRedeemed = z.infer<typeof ChannelHandoffRedeemed>;

/** What the webhook answers for an authenticated update. */
export const TelegramWebhookAck = z
  .object({ ok: z.literal(true), disposition: z.string() })
  .strict();
