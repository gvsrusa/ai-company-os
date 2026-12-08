import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import {
  AnyChannelBinding,
  ChannelBindingConfirm,
  ChannelCommand,
  ChannelProviderPairing,
} from './channel-bindings.js';

/**
 * Cowork 20b (docs/design/cowork/BATCH5.md §20b, ADR-0232 addendum): review pairing requests,
 * test the provider per operation and return one approved file to the verified requester.
 *
 * Separate facts, never merged: a **credential test** (the token still answers as the verified
 * bot), a **verified binding** (Cowork 20), a **text send**, a **document send** and an **image
 * send** test, and each **file return** with its own provider receipt. Only a provider-confirmed
 * message id counts as delivered; a send with no answer stays `unknown` and is never resent.
 * The Telegram adapter is **not yet qualified**: it only reaches a loopback stand-in.
 */

/** Hours a provider test observation stays current. */
export const CHANNEL_TEST_HOURS = 24;
/** Hours a file request stays open for review. */
export const CHANNEL_RETURN_REQUEST_HOURS = 24;
/** Most returnable sources one listing returns. */
export const CHANNEL_RETURN_SOURCES = 50;

const TelegramId = z.number().int().min(-1e15).max(1e15);
const Sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const Person = z.object({ id: Uuid, displayName: z.string().nullable() }).strict();

export const ChannelTestOperation = z.enum([
  'credential',
  'text_send',
  'document_send',
  'image_send',
]);
export type ChannelTestOperation = z.infer<typeof ChannelTestOperation>;

export const ChannelTestOutcome = z.enum([
  'passed',
  'failed',
  'unavailable',
  'rate_limited',
  'unknown',
]);

/** `POST /v1/companies/{companyId}/channels/telegram/tests`. */
export const ChannelProviderTestRun = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('credential') }).strict(),
  z
    .object({
      operation: z.enum(['text_send', 'document_send', 'image_send']),
      /** Your own active binding: the test goes only to your chat. */
      bindingId: Uuid,
    })
    .strict(),
]);
export type ChannelProviderTestRun = z.infer<typeof ChannelProviderTestRun>;

/** One provider test observation (diagnostics are sanitized reason codes only). */
export const ChannelProviderTest = z
  .object({
    id: Uuid,
    operation: ChannelTestOperation,
    outcome: ChannelTestOutcome,
    reason: z.string().nullable(),
    providerStatus: z.number().int().nullable(),
    providerMessageId: z.number().int().nullable(),
    /** The bot identity the provider answered with (credential) or the pinned one (sends). */
    botUserId: TelegramId.nullable(),
    botVersion: z.number().int().min(1),
    binding: z.object({ id: Uuid, chatId: TelegramId }).strict().nullable(),
    testedBy: Person,
    observedAt: Timestamp,
    expiresAt: Timestamp,
    /** Not expired and taken against the bot's current version. */
    current: z.boolean(),
  })
  .strict();
export type ChannelProviderTest = z.infer<typeof ChannelProviderTest>;

export const ChannelPairingDecision = z
  .object({
    decision: z.enum(['approved', 'rejected', 'removed']),
    decidedAt: Timestamp.nullable(),
    decidedBy: z.object({ id: Uuid.nullable(), displayName: z.string().nullable() }).strict(),
    bindingRevision: z.number().int().min(1).nullable(),
  })
  .strict();

/** A pairing request: a chat binding challenge as the pairing queue shows it. */
export const ChannelPairingRequest = z
  .object({
    id: Uuid,
    provider: z.literal('telegram'),
    state: z.enum(['pending', 'claimed', 'confirmed', 'rejected', 'expired']),
    requester: z
      .object({ id: Uuid, displayName: z.string().nullable(), isYou: z.boolean() })
      .strict(),
    projectId: Uuid,
    projectName: z.string().nullable(),
    commands: z.array(ChannelCommand).min(1).max(3),
    createdAt: Timestamp,
    expiresAt: Timestamp,
    /** The verified Telegram user and private chat that used the code. */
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
    /** The latest decision (approve, reject or remove). */
    decision: ChannelPairingDecision.nullable(),
    viewer: z.object({ canApprove: z.boolean(), canReject: z.boolean() }).strict(),
  })
  .strict();
export type ChannelPairingRequest = z.infer<typeof ChannelPairingRequest>;

/**
 * `POST /v1/channel-pairings/{challengeId}/approve`: the identity the person reviewed (Telegram's
 * numeric IDs, or another provider's reviewed tuple).
 */
export const ChannelPairingApprove = ChannelBindingConfirm;
export type ChannelPairingApprove = z.infer<typeof ChannelPairingApprove>;

/** `POST /v1/channel-pairings/{challengeId}/reject`. */
export const ChannelPairingReject = z.object({}).strict();

export const ChannelPairingRejected = z
  .object({
    pairing: z.union([ChannelPairingRequest, ChannelProviderPairing]),
    replayed: z.boolean(),
  })
  .strict();
export type ChannelPairingRejected = z.infer<typeof ChannelPairingRejected>;

/** Approving answers the binding (201 when made, 200 when an approval is repeated). */
export const ChannelPairingApproved = AnyChannelBinding;

export const ChannelReturnFileKind = z.enum(['document', 'image']);
export const ChannelReturnMime = z.enum([
  'image/png',
  'text/plain; charset=utf-8',
  'text/csv; charset=utf-8',
]);

export const ChannelReturnSourceRef = z
  .object({
    kind: z.literal('artifact'),
    artifactId: Uuid.nullable(),
    sha256: Sha256.nullable(),
    mime: ChannelReturnMime.nullable(),
    sizeBytes: z.number().int().min(1).nullable(),
    fileKind: ChannelReturnFileKind.nullable(),
    fileName: z.string().nullable(),
  })
  .strict();

/** One returnable source: an artifact both you and the requester may share to that chat. */
export const ChannelReturnSource = z
  .object({
    kind: z.literal('artifact'),
    artifactId: Uuid,
    sha256: Sha256,
    mime: ChannelReturnMime,
    sizeBytes: z.number().int().min(1),
    fileKind: ChannelReturnFileKind,
    fileName: z.string(),
    runId: Uuid.nullable(),
    createdAt: Timestamp,
  })
  .strict();
export type ChannelReturnSource = z.infer<typeof ChannelReturnSource>;

export const ChannelReturnDeliveryState = z.enum([
  'queued',
  'sending',
  'delivered',
  'rejected',
  'unknown',
  'fenced',
]);

/** A `/file` request from a bound chat and what became of it. */
export const ChannelReturnRequest = z
  .object({
    id: Uuid,
    provider: z.literal('telegram'),
    companyId: Uuid,
    projectId: Uuid,
    projectName: z.string().nullable(),
    state: z.enum(['pending', 'expired', 'selected', 'rejected']),
    version: z.number().int().min(1),
    requester: z
      .object({
        person: z
          .object({ id: Uuid, displayName: z.string().nullable(), isYou: z.boolean() })
          .strict(),
        external: z
          .object({ userId: TelegramId, chatId: TelegramId, display: z.string().nullable() })
          .strict(),
      })
      .strict(),
    /** The binding revision the request was made under, and the binding now. */
    binding: z
      .object({
        id: Uuid,
        revision: z.number().int().min(1),
        status: z.enum(['active', 'disconnected']),
        currentRevision: z.number().int().min(1).nullable(),
      })
      .strict(),
    /** What the person asked for, until the request is decided. */
    note: z.string().max(500).nullable(),
    receivedAt: Timestamp,
    expiresAt: Timestamp,
    decidedAt: Timestamp.nullable(),
    decidedBy: Person.nullable(),
    selection: z
      .object({
        id: Uuid,
        source: ChannelReturnSourceRef,
        botVersion: z.number().int().nullable(),
        botUserId: TelegramId.nullable(),
        reviewedBy: Uuid.nullable(),
        selectedAt: Timestamp.nullable(),
      })
      .strict()
      .nullable(),
    /** The keyed delivery attempt and the provider's receipt. */
    delivery: z
      .object({
        id: Uuid,
        state: ChannelReturnDeliveryState.nullable(),
        attemptCount: z.number().int().min(0).nullable(),
        providerMessageId: z.number().int().nullable(),
        providerStatus: z.number().int().nullable(),
        reason: z.string().nullable(),
        inFlightAtDisconnect: z.boolean().nullable(),
        notBefore: Timestamp.nullable(),
        finishedAt: Timestamp.nullable(),
      })
      .strict()
      .nullable(),
    viewer: z.object({ canReview: z.boolean() }).strict(),
  })
  .strict();
export type ChannelReturnRequest = z.infer<typeof ChannelReturnRequest>;

/** `GET /v1/channel-return-requests/{requestId}/sources`. */
export const ChannelReturnSourceList = z
  .object({ requestId: Uuid, items: z.array(ChannelReturnSource), limit: z.number().int() })
  .strict();
export type ChannelReturnSourceList = z.infer<typeof ChannelReturnSourceList>;

export const ChannelReturnBlocker = z.enum([
  'request_decided',
  'request_expired',
  'binding_disconnected',
  'binding_changed',
  'bot_unverified',
  'provider_test_required',
  'source_not_authorized',
  'requester_ineligible',
  'source_digest_mismatch',
]);
export type ChannelReturnBlocker = z.infer<typeof ChannelReturnBlocker>;

export const ChannelReturnDestination = z
  .object({
    provider: z.literal('telegram'),
    botUsername: z.string().nullable(),
    botUserId: TelegramId.nullable(),
    botVersion: z.number().int().nullable(),
    chatId: TelegramId,
    externalUserId: TelegramId,
    display: z.string().nullable(),
    bindingId: Uuid,
    bindingRevision: z.number().int().min(1),
  })
  .strict();

/** `GET /v1/channel-return-requests/{requestId}/preview?artifactId=`. */
export const ChannelReturnPreview = z
  .object({
    request: ChannelReturnRequest,
    source: ChannelReturnSource.nullable(),
    destination: ChannelReturnDestination,
    providerTest: ChannelProviderTest.nullable(),
    /** What sending a provider-controlled copy means. */
    consequence: z.string(),
    blockers: z.array(ChannelReturnBlocker),
    ready: z.boolean(),
  })
  .strict();
export type ChannelReturnPreview = z.infer<typeof ChannelReturnPreview>;

/** `POST /v1/channel-return-requests/{requestId}/confirm`: exactly what the preview showed. */
export const ChannelReturnConfirm = z
  .object({
    artifactId: Uuid,
    sha256: Sha256,
    bindingRevision: z.number().int().min(1),
    expectedVersion: z.number().int().min(1),
  })
  .strict();
export type ChannelReturnConfirm = z.infer<typeof ChannelReturnConfirm>;

/** `POST /v1/channel-return-requests/{requestId}/reject`. */
export const ChannelReturnReject = z.object({ expectedVersion: z.number().int().min(1) }).strict();
export type ChannelReturnReject = z.infer<typeof ChannelReturnReject>;

export const ChannelReturnDecided = z
  .object({ request: ChannelReturnRequest, replayed: z.boolean() })
  .strict();
export type ChannelReturnDecided = z.infer<typeof ChannelReturnDecided>;

/** `POST /v1/companies/{companyId}/channels/telegram/returns/retry`: one delivery pass. */
export const ChannelReturnPass = z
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
export type ChannelReturnPass = z.infer<typeof ChannelReturnPass>;

/** `GET /v1/companies/{companyId}/channels/pairing`. */
export const ChannelPairingOverview = z
  .object({
    companyId: Uuid,
    adapter: z
      .object({
        provider: z.literal('telegram'),
        qualification: z.literal('not_yet_qualified'),
        available: z.boolean(),
      })
      .strict(),
    bot: z
      .object({
        id: Uuid,
        status: z.enum(['unverified', 'verified']),
        version: z.number().int().min(1),
        botUserId: TelegramId.nullable(),
        username: z.string().nullable(),
        backoffUntil: Timestamp.nullable(),
      })
      .strict()
      .nullable(),
    /** The latest visible test of each operation. */
    tests: z.array(ChannelProviderTest),
    pairings: z.array(ChannelPairingRequest),
    returns: z.array(ChannelReturnRequest),
    viewer: z
      .object({
        canTestCredentials: z.boolean(),
        /** Your own active binding, where send tests go. */
        ownBindingId: Uuid.nullable(),
        canReview: z.boolean(),
        seesAll: z.boolean(),
      })
      .strict(),
  })
  .strict();
export type ChannelPairingOverview = z.infer<typeof ChannelPairingOverview>;
