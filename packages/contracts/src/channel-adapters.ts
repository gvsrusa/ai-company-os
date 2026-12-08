import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import {
  ChannelCommand,
  ChannelProviderBinding,
  ChannelProviderPairing,
  SecretReference,
} from './channel-bindings.js';

/**
 * Cowork 21 (docs/design/cowork/BATCH6.md §21, ADR-0232; shared transport identity of migration
 * 0235 / ADR-0241): six further channel adapters, each qualified **per operation**.
 *
 * - Every provider has one company account (`channel_accounts`) whose credentials are stored only
 *   as `vault:`/`env:` references, in the provider's credential roles.
 * - Provider IDs (account, actor, conversation, event, message) are opaque provider-scoped text.
 * - A credential check, an inbound event, a text delivery, a document return, an image return and
 *   revocation each have their own qualification record. **None is qualified** at this build:
 *   records read `not_run`, `unsupported` or `blocked`, and `liveEnabled` is always false. Test
 *   observations come only from a loopback stand-in and never qualify anything.
 * - Personal WeChat is `blocked` (no permitted integration) and is separate from corporate WeCom.
 * - Pairing (slice 21 follow-up, ADR-0241 amendment): an authenticated callback claims a code
 *   with the verified actor and conversation; the person who started it approves exactly that
 *   reviewed tuple in web, which makes one binding and one immutable approval receipt.
 */

export const ChannelAdapterProvider = z.enum([
  'slack',
  'discord',
  'wecom',
  'lark',
  'dingtalk',
  'wechat',
]);
export type ChannelAdapterProvider = z.infer<typeof ChannelAdapterProvider>;

export const ChannelOperation = z.enum([
  'credential_check',
  'inbound_event',
  'text_delivery',
  'document_return',
  'image_return',
  'revocation',
]);
export type ChannelOperation = z.infer<typeof ChannelOperation>;

/** Credential roles per provider, in stored order. Personal WeChat has none. */
export const CHANNEL_CREDENTIAL_ROLES = {
  slack: ['botToken', 'signingSecret'],
  discord: ['botToken', 'publicKey'],
  wecom: ['corpId', 'agentId', 'corpSecret', 'callbackToken', 'encodingAesKey'],
  lark: ['appId', 'appSecret', 'verificationToken', 'encryptKey'],
  dingtalk: ['clientId', 'clientSecret'],
  wechat: [],
} as const satisfies Record<ChannelAdapterProvider, readonly string[]>;

export const ChannelCredentialRole = z.enum([
  'botToken',
  'signingSecret',
  'publicKey',
  'corpId',
  'agentId',
  'corpSecret',
  'callbackToken',
  'encodingAesKey',
  'appId',
  'appSecret',
  'verificationToken',
  'encryptKey',
  'clientId',
  'clientSecret',
]);
export type ChannelCredentialRole = z.infer<typeof ChannelCredentialRole>;

/** Where one operation stands. `qualified` needs live evidence no build has recorded yet. */
export const ChannelQualificationState = z.enum(['not_run', 'unsupported', 'blocked']);

export const ChannelQualification = z
  .object({
    provider: ChannelAdapterProvider,
    operation: ChannelOperation,
    state: ChannelQualificationState,
    reason: z.enum([
      'no_live_evidence',
      'file_upload_not_implemented',
      'payload_decryption_not_implemented',
      'no_permitted_integration',
    ]),
    liveEnabled: z.literal(false),
    adapterBuild: z.string().min(1).max(200),
    evidence: z.null(),
  })
  .strict();
export type ChannelQualification = z.infer<typeof ChannelQualification>;

/** An opaque provider-scoped ID. */
const ProviderId = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => !/\p{Cc}/u.test(s), 'No control characters');

export const ChannelAccount = z
  .object({
    id: Uuid,
    status: z.enum(['unverified', 'verified']),
    externalAccountId: ProviderId.nullable(),
    displayName: z.string().max(160).nullable(),
    version: z.number().int().min(1),
    updatedAt: Timestamp,
    /** Owners and admins only: role → reference (null when not set). */
    credentials: z.record(z.string(), SecretReference.nullable()).nullable(),
    /** Owners and admins only: where the provider sends callbacks. */
    ingressPath: z.string().nullable(),
  })
  .strict();
export type ChannelAccount = z.infer<typeof ChannelAccount>;

export const ChannelAdapterChallenge = z
  .object({
    id: Uuid,
    projectId: Uuid,
    commands: z.array(ChannelCommand).min(1).max(3),
    state: z.enum(['pending', 'claimed']),
    expiresAt: Timestamp,
  })
  .strict();

/** `GET /v1/companies/{companyId}/channels/{provider}`. */
export const ChannelAdapterOverview = z
  .object({
    companyId: Uuid,
    provider: ChannelAdapterProvider,
    credentialRoles: z.array(ChannelCredentialRole).max(8),
    account: ChannelAccount.nullable(),
    qualification: z.array(ChannelQualification).length(6),
    adapter: z
      .object({
        build: z.string().min(1).max(200),
        /** A loopback stand-in is configured (development and test only). */
        standInAvailable: z.boolean(),
        liveEnabled: z.literal(false),
        /** Provider callbacks can be resolved and are processed here (development and test). */
        ingressAvailable: z.boolean(),
      })
      .strict(),
    challenge: ChannelAdapterChallenge.nullable(),
    /** Pairing requests of this account (your own; owners and admins: the company's). */
    pairings: z.array(ChannelProviderPairing),
    /** Bindings of this account (your own; owners and admins: the company's). */
    bindings: z.array(ChannelProviderBinding),
    viewer: z.object({ canConfigure: z.boolean(), canPair: z.boolean() }).strict(),
  })
  .strict();
export type ChannelAdapterOverview = z.infer<typeof ChannelAdapterOverview>;

/** `PUT /v1/companies/{companyId}/channels/{provider}` (owners and admins). */
export const ChannelAccountConfigure = z
  .object({
    credentials: z.partialRecord(ChannelCredentialRole, SecretReference),
    /** The account's current version; 0 creates it. */
    expectedVersion: z.number().int().min(0),
  })
  .strict()
  .refine((v) => new Set(Object.values(v.credentials)).size === Object.keys(v.credentials).length, {
    path: ['credentials'],
    message: 'Each credential needs its own reference',
  });
export type ChannelAccountConfigure = z.infer<typeof ChannelAccountConfigure>;

/** Whether a configure body names exactly the provider's credential roles. */
export function credentialsComplete(
  provider: ChannelAdapterProvider,
  credentials: Partial<Record<ChannelCredentialRole, string>>,
): boolean {
  const roles: readonly string[] = CHANNEL_CREDENTIAL_ROLES[provider];
  const given = Object.keys(credentials);
  return (
    provider !== 'wechat' &&
    given.length === roles.length &&
    roles.every((r) => typeof credentials[r as ChannelCredentialRole] === 'string')
  );
}

/** `POST …/{provider}/tests` (owners and admins). */
export const ChannelAdapterTestRun = z
  .object({
    operation: z.enum(['credential_check', 'text_delivery']),
    /** Text delivery only: an active binding of this provider account. */
    bindingId: Uuid.optional(),
  })
  .strict()
  .refine((v) => (v.operation === 'text_delivery') === (v.bindingId !== undefined), {
    path: ['bindingId'],
    message: 'A text delivery test names exactly one binding; a credential check names none',
  });
export type ChannelAdapterTestRun = z.infer<typeof ChannelAdapterTestRun>;

export const ChannelAdapterTest = z
  .object({
    provider: ChannelAdapterProvider,
    operation: z.enum(['credential_check', 'text_delivery']),
    bindingId: Uuid.nullable(),
    /** `accepted`: taken for asynchronous processing, delivery not confirmed. */
    outcome: z.enum([
      'passed',
      'accepted',
      'rejected',
      'rate_limited',
      'unavailable',
      'unknown',
      'not_run',
    ]),
    reason: z.string().nullable(),
    observed: z
      .object({
        externalAccountId: ProviderId,
        actorId: ProviderId.nullable(),
        displayName: z.string().max(160).nullable(),
      })
      .strict()
      .nullable(),
    providerMessageRef: ProviderId.nullable(),
    evidenceScope: z.enum(['none', 'loopback_stand_in']),
    qualifies: z.literal(false),
    adapterBuild: z.string().min(1).max(200),
    observedAt: Timestamp,
    overview: ChannelAdapterOverview,
  })
  .strict();
export type ChannelAdapterTest = z.infer<typeof ChannelAdapterTest>;

/** `POST …/{provider}/challenges` (owners, admins, members). */
export const ChannelAdapterChallengeCreate = z
  .object({
    projectId: Uuid,
    commands: z.array(ChannelCommand).min(1).max(3),
  })
  .strict();
export type ChannelAdapterChallengeCreate = z.infer<typeof ChannelAdapterChallengeCreate>;

export const ChannelAdapterChallengeCreated = z
  .object({
    id: Uuid,
    provider: ChannelAdapterProvider,
    projectId: Uuid,
    commands: z.array(ChannelCommand).min(1).max(3),
    state: z.literal('pending'),
    expiresAt: Timestamp,
    /** Shown once; only its hash is kept. */
    code: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
    /** What to send the app in a direct message. */
    pairText: z.string(),
  })
  .strict();
export type ChannelAdapterChallengeCreated = z.infer<typeof ChannelAdapterChallengeCreated>;

/** The acknowledgement a provider callback gets (Discord receives an interaction response). */
export const ChannelIngressAck = z.union([
  z.object({ ok: z.literal(true) }).strict(),
  z.object({ challenge: z.string() }).strict(),
  z
    .object({
      type: z.number().int(),
      data: z
        .object({
          content: z.string(),
          flags: z.number().int(),
          allowed_mentions: z.object({ parse: z.array(z.string()) }).strict(),
        })
        .strict()
        .optional(),
    })
    .strict(),
]);
