import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { CoworkSession, SESSION_BODY_MAX, SessionMessage } from './cowork-sessions.js';

/**
 * Cowork 14g (docs/design/cowork/BATCH6.md §14g, ADR-0245): consented media in a session,
 * dictation into an editable draft and temporary-byte disposal.
 *
 * A person stages an image or audio file, or a recording they opted into, inside one session.
 * Staged media is theirs alone and is disposed of 24 hours after intake unless they send it.
 * Before any byte leaves its custody boundary the preview names the destination, its location,
 * the model (when one is involved), the privacy class, the expected charge and how long the
 * bytes are kept; confirming binds to that review (`consentDigest`). Sending and transcribing
 * are separate reviewed effects. A changed destination or audience gives another digest, so an
 * older consent confirms nothing.
 *
 * No destination is claimed that this build cannot deliver to: a model destination and
 * transcription are offered only when a qualified backend exists, and otherwise say why not.
 */

export const SESSION_MEDIA_BYTES_MAX = 512 * 1024;
export const SESSION_MEDIA_DIMENSION_MAX = 8192;
export const SESSION_MEDIA_DURATION_MAX_MS = 10 * 60 * 1000;
/** Staged media is disposed of this long after intake unless it is sent. */
export const SESSION_MEDIA_STAGING_HOURS = 24;

export const SESSION_MEDIA_IMAGE_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const;
export const SESSION_MEDIA_AUDIO_TYPES = [
  'audio/wav',
  'audio/ogg',
  'audio/webm',
  'audio/mpeg',
  'audio/mp4',
] as const;
export const SessionMediaType = z.enum([
  ...SESSION_MEDIA_IMAGE_TYPES,
  ...SESSION_MEDIA_AUDIO_TYPES,
]);
export type SessionMediaType = z.infer<typeof SessionMediaType>;

export const SessionMediaModality = z.enum(['image', 'audio']);
export type SessionMediaModality = z.infer<typeof SessionMediaModality>;
export const SessionMediaSource = z.enum(['file', 'recording']);
/** `privateOnly`: never sent to a cloud destination; only a qualified private route may take it. */
export const SessionMediaPrivacy = z.enum(['standard', 'privateOnly']);
export type SessionMediaPrivacy = z.infer<typeof SessionMediaPrivacy>;
export const SessionMediaState = z.enum(['staged', 'sent', 'discarded', 'expired', 'revoked']);
export type SessionMediaState = z.infer<typeof SessionMediaState>;

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const Base64 = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/, 'Expected base64 bytes');

/** The declared type without parameters (`audio/webm;codecs=opus` declares `audio/webm`). */
export function declaredEssence(type: string): string {
  return (type.split(';')[0] ?? '').trim().toLowerCase();
}

/** `POST /v1/cowork-sessions/{sessionId}/media`: stage one file or recording. */
export const SessionMediaIntake = z
  .object({
    /** Chosen by the client and kept across retries: one staged item per upload. */
    clientUploadId: Uuid,
    modality: SessionMediaModality,
    source: SessionMediaSource,
    /** Required (true) for a recording: the person opted into recording from their microphone. */
    recordingOptIn: z.boolean().default(false),
    privacyClass: SessionMediaPrivacy,
    fileName: z.string().min(1).max(200).nullable().default(null),
    /** What the browser said the bytes are; the API sniffs them and refuses a mismatch. */
    declaredType: z.string().min(3).max(100),
    dataBase64: Base64.min(4),
  })
  .strict()
  .refine((v) => v.source === 'file' || (v.modality === 'audio' && v.recordingOptIn), {
    message: 'Recording needs your explicit opt-in, and only audio is recorded',
    path: ['recordingOptIn'],
  })
  .meta({ id: 'SessionMediaIntake' });
export type SessionMediaIntake = z.input<typeof SessionMediaIntake>;

export const SessionMediaDisposal = z
  .object({
    reason: z.enum(['discarded', 'expired', 'revoked', 'session_purged']),
    disposedAt: Timestamp,
    /** Verified in the disposing transaction: no byte row of this item is left. */
    bytesRemoved: z.boolean(),
    attemptsClosed: z.number().int().min(0),
    digest: Digest,
    byteSize: z.number().int().positive(),
  })
  .strict()
  .meta({ id: 'SessionMediaDisposal' });
export type SessionMediaDisposal = z.infer<typeof SessionMediaDisposal>;

export const SessionMedia = z
  .object({
    id: Uuid,
    sessionId: Uuid,
    uploaderId: Uuid,
    clientUploadId: Uuid,
    modality: SessionMediaModality,
    source: SessionMediaSource,
    privacyClass: SessionMediaPrivacy,
    /** Cleared when the item is disposed of. */
    fileName: z.string().nullable(),
    declaredType: z.string(),
    sniffedType: SessionMediaType,
    byteSize: z.number().int().positive(),
    digest: Digest,
    dimensions: z
      .object({ width: z.number().int().positive(), height: z.number().int().positive() })
      .strict()
      .nullable(),
    /** Measured from the bytes (WAV, Ogg); null when the format does not say. */
    durationMs: z.number().int().min(0).nullable(),
    state: SessionMediaState,
    revision: z.number().int().positive(),
    /** The latest reviewed preview (0 before any). */
    consentRevision: z.number().int().min(0),
    messageId: Uuid.nullable(),
    sentAt: Timestamp.nullable(),
    /** When staged media is disposed of unless sent; null once it is no longer staged. */
    expiresAt: Timestamp.nullable(),
    createdAt: Timestamp,
    disposal: SessionMediaDisposal.nullable(),
    /** Whether the caller may send / discard (or revoke) it now. */
    canSend: z.boolean(),
    canDispose: z.boolean(),
  })
  .strict()
  .meta({ id: 'SessionMedia' });
export type SessionMedia = z.infer<typeof SessionMedia>;

export const SessionMediaList = z
  .object({
    sessionId: Uuid,
    /** The caller's staged media and every attachment sent to the session, oldest first. */
    items: z.array(SessionMedia),
    limits: z
      .object({
        bytesMax: z.number().int().positive(),
        dimensionMax: z.number().int().positive(),
        durationMaxMs: z.number().int().positive(),
        stagingHours: z.number().int().positive(),
        types: z.array(SessionMediaType),
      })
      .strict(),
    /** Whether the caller can stage and send media in this session (send authority). */
    canSend: z.boolean(),
  })
  .strict()
  .meta({ id: 'SessionMediaList' });
export type SessionMediaList = z.infer<typeof SessionMediaList>;

/**
 * One reviewed destination. `session`: the bytes become an attachment of a message in this
 * session, readable by its role holders, and stay inside the platform. `model`: the bytes go to a
 * model route. `transcription`: the bytes go to a speech-to-text backend.
 */
export const SessionMediaDestination = z
  .object({
    kind: z.enum(['session', 'model', 'transcription']),
    state: z.enum(['available', 'unavailable', 'denied']),
    /** Stable reason when not available (e.g. `media_model_input_unavailable`). */
    code: z.string().nullable(),
    reason: z.string().nullable(),
    location: z.enum(['platform', 'privateLocal', 'configuredEndpoint']).nullable(),
    /** scheme://host[:port] the bytes would go to, or a platform label; never a credential. */
    destination: z.string().nullable(),
    model: z.string().nullable(),
    /** Who can read the bytes there (session role holders), when the destination is a session. */
    audience: z.number().int().min(0).nullable(),
    estimateMicros: z.number().int().min(0).nullable(),
    capMicros: z.number().int().min(0).nullable(),
    /** How long the bytes are kept at the destination. */
    retention: z.string().nullable(),
    /** A private-only item never falls back to a cloud destination. */
    cloudFallback: z.enum(['notApplicable', 'denied']),
  })
  .strict()
  .meta({ id: 'SessionMediaDestination' });
export type SessionMediaDestination = z.infer<typeof SessionMediaDestination>;

export const SessionMediaEffect = z
  .object({
    destination: SessionMediaDestination,
    /** Other destinations this item could not use, each with its reason. */
    alternatives: z.array(SessionMediaDestination),
    available: z.boolean(),
    consentDigest: Digest,
  })
  .strict()
  .meta({ id: 'SessionMediaEffect' });
export type SessionMediaEffect = z.infer<typeof SessionMediaEffect>;

/** `POST …/media/{mediaId}/preview` (body `{}`): record what the person reviews now. */
export const SessionMediaPreviewRequest = z
  .object({})
  .strict()
  .meta({ id: 'SessionMediaPreviewRequest' });
export const SessionMediaPreview = z
  .object({
    media: SessionMedia,
    consentRevision: z.number().int().positive(),
    privacyClass: SessionMediaPrivacy,
    send: SessionMediaEffect,
    transcription: SessionMediaEffect,
  })
  .strict()
  .meta({ id: 'SessionMediaPreview' });
export type SessionMediaPreview = z.infer<typeof SessionMediaPreview>;

/** `POST …/media/{mediaId}/send`: pin the media to one new message, exactly as reviewed. */
export const SessionMediaSend = z
  .object({
    clientMessageId: Uuid,
    /** The session's message revision (append precondition). */
    expectedRevision: z.number().int().min(0),
    body: z
      .string()
      .max(SESSION_BODY_MAX)
      .refine((s) => s.trim().length > 0, 'Write a message before sending it'),
    consentDigest: Digest,
  })
  .strict()
  .meta({ id: 'SessionMediaSend' });
export type SessionMediaSend = z.infer<typeof SessionMediaSend>;

export const SessionMediaSent = z
  .object({
    media: SessionMedia,
    message: SessionMessage,
    session: CoworkSession,
    replayed: z.boolean(),
  })
  .strict()
  .meta({ id: 'SessionMediaSent' });
export type SessionMediaSent = z.infer<typeof SessionMediaSent>;

/** `POST …/media/{mediaId}/transcriptions`: a separate reviewed effect. */
export const SessionMediaTranscriptionRequest = z
  .object({ clientAttemptId: Uuid, consentDigest: Digest })
  .strict()
  .meta({ id: 'SessionMediaTranscriptionRequest' });
export type SessionMediaTranscriptionRequest = z.infer<typeof SessionMediaTranscriptionRequest>;

export const SessionMediaTranscription = z
  .object({
    id: Uuid,
    mediaId: Uuid,
    clientAttemptId: Uuid,
    consentRevision: z.number().int().positive(),
    /** `unavailable`: no qualified backend; nothing left and nothing was charged. */
    state: z.enum(['unavailable', 'pending', 'completed', 'failed', 'discarded']),
    code: z.string().nullable(),
    reason: z.string().nullable(),
    backend: z.string().nullable(),
    location: z.enum(['privateLocal', 'configuredEndpoint']).nullable(),
    destination: z.string().nullable(),
    requestsSent: z.number().int().min(0).max(1),
    charge: z
      .object({
        settlement: z.enum(['none', 'free', 'settled', 'ambiguous']),
        capMicros: z.number().int().min(0).nullable(),
        settledMicros: z.number().int().min(0).nullable(),
      })
      .strict(),
    /** The editable draft, labelled a draft until the person sends their revision. */
    transcript: z
      .object({ revision: z.number().int().min(0), text: z.string(), label: z.literal('draft') })
      .strict()
      .nullable(),
    createdAt: Timestamp,
    completedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'SessionMediaTranscription' });
export type SessionMediaTranscription = z.infer<typeof SessionMediaTranscription>;

/** `DELETE …/media/{mediaId}` (If-Match: the media revision): discard staged or revoke sent. */
export const SessionMediaDisposed = z
  .object({ media: SessionMedia })
  .strict()
  .meta({ id: 'SessionMediaDisposed' });
export type SessionMediaDisposed = z.infer<typeof SessionMediaDisposed>;
