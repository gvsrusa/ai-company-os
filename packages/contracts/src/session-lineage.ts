import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { CoworkSession, SESSION_TITLE_MAX } from './cowork-sessions.js';
import { TurnPin, TurnPinInput } from './session-turns.js';

/**
 * Cowork 14f (docs/design/cowork/BATCH6.md §14f, ADR-0244): fork at a message, reviewed
 * cross-conversation `@@` disclosure and sponsored agent-created conversations.
 *
 * - **Fork**: a person who can read a session reviews a fork through one of its messages (the
 *   copied prefix, the file pins still qualified for them, the references they can no longer read
 *   and so drop) and confirms exactly that review. The child is private to them and holds the
 *   parent's messages through the selected one; no draft, participant, approval, turn or other
 *   execution authority, and no later message.
 * - **`@@` disclosure**: an exact, sanitized excerpt of one message is delivered once to one
 *   conversation the person can write in, in the same project, after they reviewed the exact text,
 *   the destination and who is in it (the recipient revision). One explicit hop: a delivered
 *   excerpt is never disclosed again. Frozen for 22e: `DisclosureProof`.
 * - **Agent-created conversations**: the person who authorized a turn grants its run an explicit
 *   allowance (a count and an expiry). The run, authenticated by its signed envelope, creates empty
 *   conversations owned by that sponsor; each consumes one slot and starts no run.
 */

export const DISCLOSURE_EXCERPT_MAX = 4000;
/** A disclosure review is confirmable for at most this long. */
export const DISCLOSURE_REVIEW_TTL_SECONDS = 15 * 60;
export const SESSION_ALLOWANCE_MAX = 5;
export const SESSION_ALLOWANCE_TTL_HOURS = 24;

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const Title = z
  .string()
  .max(SESSION_TITLE_MAX)
  .refine((s) => s.trim().length > 0, 'Give the conversation a title');

// ------------------------------------------------------------------------------------ fork
export const ForkPreviewRequest = z
  .object({ messageId: Uuid })
  .strict()
  .meta({ id: 'ForkPreviewRequest' });
export type ForkPreviewRequest = z.infer<typeof ForkPreviewRequest>;

/** What a fork through one message would copy and leave behind, for the caller now. */
export const ForkPreview = z
  .object({
    sessionId: Uuid,
    parent: z
      .object({
        sessionId: Uuid,
        title: z.string(),
        messageId: Uuid,
        sequence: z.number().int().positive(),
      })
      .strict(),
    scope: z.object({ companyId: Uuid, projectId: Uuid, projectName: z.string() }).strict(),
    /** Messages copied: the parent's 1..sequence. */
    messageCount: z.number().int().positive(),
    /** Messages after the selected one, never copied. */
    laterMessages: z.number().int().min(0),
    prefixDigest: Digest,
    /** File pins of the copied turns as they stand for the caller now; only qualified ones carry. */
    pins: z.array(TurnPin),
    references: z
      .object({ retained: z.number().int().min(0), dropped: z.number().int().min(0) })
      .strict(),
    /** What a fork never copies. */
    excluded: z.array(z.string()),
    suggestedTitle: z.string(),
    /** Binds the confirmation to exactly this review. */
    reviewDigest: Digest,
  })
  .strict()
  .meta({ id: 'ForkPreview' });
export type ForkPreview = z.infer<typeof ForkPreview>;

export const ForkCreate = z
  .object({
    /** Chosen by the client and kept across retries: one child per confirmed fork. */
    clientRequestId: Uuid,
    messageId: Uuid,
    messageSequence: z.number().int().positive(),
    prefixDigest: Digest,
    reviewDigest: Digest,
    title: Title,
  })
  .strict()
  .meta({ id: 'ForkCreate' });
export type ForkCreate = z.infer<typeof ForkCreate>;

const SessionRef = z
  .object({
    sessionId: Uuid,
    /** Null when the reader cannot read that session now. */
    title: z.string().nullable(),
    readable: z.boolean(),
  })
  .strict();

export const ForkOrigin = z
  .object({
    kind: z.literal('fork'),
    parent: SessionRef.extend({ messageId: Uuid, sequence: z.number().int().positive() }).strict(),
    prefixDigest: Digest,
    pins: z.array(TurnPinInput),
    referencesDropped: z.number().int().min(0),
    createdBy: Uuid,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ForkOrigin' });
export type ForkOrigin = z.infer<typeof ForkOrigin>;

export const AgentOrigin = z
  .object({
    kind: z.literal('agent'),
    agentId: Uuid,
    agentName: z.string().nullable(),
    sponsorId: Uuid,
    runId: Uuid,
    mandateId: Uuid.nullable(),
    allowanceId: Uuid,
    originSession: SessionRef,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'AgentOrigin' });
export type AgentOrigin = z.infer<typeof AgentOrigin>;

/** A delivered excerpt as either end sees it; the other end only while the reader can read it. */
export const DisclosureMark = z
  .object({
    disclosureId: Uuid,
    /** The message at this end (the source message, or the delivered message). */
    messageId: Uuid,
    actorId: Uuid,
    /** The other end, or null when the reader cannot read it now. */
    other: SessionRef.extend({ messageId: Uuid }).strict().nullable(),
    deliveredAt: Timestamp,
  })
  .strict()
  .meta({ id: 'DisclosureMark' });
export type DisclosureMark = z.infer<typeof DisclosureMark>;

export const SessionLineage = z
  .object({
    sessionId: Uuid,
    origin: z.discriminatedUnion('kind', [ForkOrigin, AgentOrigin]).nullable(),
    /** Excerpts delivered into this session. */
    received: z.array(DisclosureMark),
    /** Excerpts of this session's messages delivered elsewhere. */
    sent: z.array(DisclosureMark),
  })
  .strict()
  .meta({ id: 'SessionLineage' });
export type SessionLineage = z.infer<typeof SessionLineage>;

export const ForkCreated = z
  .object({ session: CoworkSession, lineage: SessionLineage, replayed: z.boolean() })
  .strict()
  .meta({ id: 'ForkCreated' });
export type ForkCreated = z.infer<typeof ForkCreated>;

// ------------------------------------------------------------------------------ disclosure
/** Where an excerpt goes. Only a conversation today; the union is the extension point. */
export const DisclosureDestination = z
  .discriminatedUnion('kind', [z.object({ kind: z.literal('session'), sessionId: Uuid }).strict()])
  .meta({ id: 'DisclosureDestination' });
export type DisclosureDestination = z.infer<typeof DisclosureDestination>;

const Excerpt = z
  .string()
  .max(DISCLOSURE_EXCERPT_MAX)
  .refine((s) => s.trim().length > 0, 'Choose the text to share');

export const DisclosurePreviewRequest = z
  .object({ messageId: Uuid, excerpt: Excerpt, destination: DisclosureDestination })
  .strict()
  .meta({ id: 'DisclosurePreviewRequest' });
export type DisclosurePreviewRequest = z.infer<typeof DisclosurePreviewRequest>;

export const DisclosurePreview = z
  .object({
    source: z
      .object({
        sessionId: Uuid,
        messageId: Uuid,
        sequence: z.number().int().positive(),
        /** The source message's immutable revision. */
        contentDigest: Digest,
      })
      .strict(),
    /** Exactly the text that would be delivered (control and direction-override characters
     * removed). */
    excerpt: z.string(),
    excerptStart: z.number().int().min(0),
    excerptDigest: Digest,
    destination: z
      .object({
        kind: z.literal('session'),
        sessionId: Uuid,
        title: z.string(),
        projectName: z.string(),
        /** Moves whenever someone joins or leaves the destination. */
        recipientRevision: z.number().int().min(0),
        recipients: z.array(
          z.object({ userId: Uuid, role: z.enum(['owner', 'manager', 'participant']) }).strict(),
        ),
      })
      .strict(),
    hop: z.literal(1),
    expiresAt: Timestamp,
    reviewDigest: Digest,
  })
  .strict()
  .meta({ id: 'DisclosurePreview' });
export type DisclosurePreview = z.infer<typeof DisclosurePreview>;

export const DisclosureCreate = z
  .object({
    /** Chosen by the client and kept across retries: one delivery per confirmed review. */
    clientRequestId: Uuid,
    messageId: Uuid,
    excerpt: Excerpt,
    destination: DisclosureDestination,
    recipientRevision: z.number().int().min(0),
    expiresAt: Timestamp,
    reviewDigest: Digest,
  })
  .strict()
  .meta({ id: 'DisclosureCreate' });
export type DisclosureCreate = z.infer<typeof DisclosureCreate>;

/** Frozen for 22e: what a delivered excerpt is bound to. */
export const DisclosureProof = z
  .object({
    disclosureId: Uuid,
    sourceSessionId: Uuid,
    sourceMessageId: Uuid,
    sourceSequence: z.number().int().positive(),
    sourceContentDigest: Digest,
    excerptDigest: Digest,
    destinationSessionId: Uuid,
    destinationMessageId: Uuid,
    recipientRevision: z.number().int().min(0),
    hop: z.literal(1),
  })
  .strict()
  .meta({ id: 'DisclosureProof' });
export type DisclosureProof = z.infer<typeof DisclosureProof>;

export const Disclosure = z
  .object({
    id: Uuid,
    state: z.literal('delivered'),
    proof: DisclosureProof,
    /** Null when the reader cannot read the source now. */
    source: SessionRef.nullable(),
    destination: SessionRef.extend({ messageId: Uuid }).strict(),
    excerpt: z.string(),
    excerptStart: z.number().int().min(0),
    actorId: Uuid,
    expiresAt: Timestamp,
    deliveredAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Disclosure' });
export type Disclosure = z.infer<typeof Disclosure>;

export const DisclosureCreated = z
  .object({ disclosure: Disclosure, replayed: z.boolean() })
  .strict()
  .meta({ id: 'DisclosureCreated' });
export type DisclosureCreated = z.infer<typeof DisclosureCreated>;

// ------------------------------------------------------------------------- agent creation
export const SessionAllowanceCreate = z
  .object({
    maxSessions: z.number().int().min(1).max(SESSION_ALLOWANCE_MAX),
    expiresAt: Timestamp,
  })
  .strict()
  .meta({ id: 'SessionAllowanceCreate' });
export type SessionAllowanceCreate = z.infer<typeof SessionAllowanceCreate>;

export const SessionAllowance = z
  .object({
    id: Uuid,
    sessionId: Uuid,
    turnId: Uuid,
    runId: Uuid,
    agentId: Uuid,
    sponsorId: Uuid,
    mandateId: Uuid.nullable(),
    maxSessions: z.number().int().min(1).max(SESSION_ALLOWANCE_MAX),
    used: z.number().int().min(0),
    state: z.enum(['active', 'exhausted', 'expired', 'revoked']),
    expiresAt: Timestamp,
    revokedAt: Timestamp.nullable(),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'SessionAllowance' });
export type SessionAllowance = z.infer<typeof SessionAllowance>;

export const SessionAllowanceView = z
  .object({ turnId: Uuid, allowance: SessionAllowance.nullable() })
  .strict()
  .meta({ id: 'SessionAllowanceView' });
export type SessionAllowanceView = z.infer<typeof SessionAllowanceView>;

/** Sent by a run with its signed envelope; everything else is resolved from the run. */
export const AgentSessionCreate = z
  .object({ clientRequestId: Uuid, title: Title })
  .strict()
  .meta({ id: 'AgentSessionCreate' });
export type AgentSessionCreate = z.infer<typeof AgentSessionCreate>;

export const AgentSessionCreated = z
  .object({
    sessionId: Uuid,
    companyId: Uuid,
    projectId: Uuid,
    title: z.string(),
    sponsorId: Uuid,
    agentId: Uuid,
    runId: Uuid,
    allowance: z.object({ used: z.number().int().min(0), maxSessions: z.number().int() }).strict(),
    /** A new conversation starts no run. */
    runsStarted: z.literal(0),
    replayed: z.boolean(),
  })
  .strict()
  .meta({ id: 'AgentSessionCreated' });
export type AgentSessionCreated = z.infer<typeof AgentSessionCreated>;
