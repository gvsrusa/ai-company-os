import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { SESSION_BODY_MAX } from './cowork-sessions.js';
import { SessionTurnIdentity, TurnCommand, TurnPinInput, TurnState } from './session-turns.js';

/**
 * Cowork 14d (docs/design/cowork/BATCH6.md §14d, ADR-0242): a personal draft queue per session,
 * queued sends and targeted interjection into one named turn.
 *
 * A person's queue holds their own drafts for one session; nobody else ever reads them. Each
 * draft keeps a stable `clientSendId`, its own `revision` and a place in the queue (the queue's
 * `revision` moves on every change, so two tabs never overwrite each other's order). A draft is
 * delivered either as an ordinary queued send (`queue`: a message, or with a reviewed command a
 * 14c turn) or as an interjection (`interject`) to exactly the turn it names
 * (`SessionTurnIdentity`). `payloadDigest` binds what was reviewed and is what the turn's backend
 * acknowledges.
 *
 * States: `queued` (unsent, editable), `submitted` (claimed; for an interjection, waiting for its
 * turn), `acknowledged` (the turn's backend acknowledged it), `failed` (the backend refused it;
 * editable again) and `outcome_unknown` (the backend took it but the turn ended without
 * acknowledging: fenced until the backend settles it). An interjection whose turn ended before
 * the backend took it returns to `queued` with a failure note for explicit retargeting; it never
 * moves to another turn by itself. Interjection is offered only for a turn whose backend declared
 * the protocol; every other turn offers ordinary queueing.
 */

export const DRAFT_QUEUE_MAX = 50;
export const DRAFT_QUEUE_TARGETS_MAX = 20;
export const INTERJECTION_REASON_MAX = 500;
export const INTERJECTION_PROTOCOL = 'interjection.v1';

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const Body = z
  .string()
  .max(SESSION_BODY_MAX)
  .refine((s) => s.trim().length > 0, 'Write a message before queueing it');

export const DraftDeliveryMode = z.enum(['queue', 'interject']);
export type DraftDeliveryMode = z.infer<typeof DraftDeliveryMode>;

export const QueuedDraftState = z.enum([
  'queued',
  'submitted',
  'acknowledged',
  'failed',
  'outcome_unknown',
]);
export type QueuedDraftState = z.infer<typeof QueuedDraftState>;

/** The stored command of an executable queued draft (`planDraftId` null when none). */
const StoredCommand = TurnCommand.extend({ planDraftId: Uuid.nullable() }).strict();

export const QueuedDraft = z
  .object({
    id: Uuid,
    sessionId: Uuid,
    position: z.number().int().positive(),
    revision: z.number().int().positive(),
    clientSendId: Uuid,
    body: z.string(),
    deliveryMode: DraftDeliveryMode,
    /** The exact turn an interjection is for; null for a queued send. */
    target: SessionTurnIdentity.nullable(),
    /** That turn's state now. */
    targetState: TurnState.nullable(),
    command: StoredCommand.nullable(),
    pins: z.array(TurnPinInput),
    payloadDigest: Digest,
    state: QueuedDraftState,
    /** The turn a queued command became. */
    turnId: Uuid.nullable(),
    /** The message a queued send became. */
    messageId: Uuid.nullable(),
    /** Set by the turn's backend when it acknowledged delivery. */
    acknowledgementId: Uuid.nullable(),
    /** Why it failed, returned to the queue, or is fenced. */
    failure: z.object({ code: z.string(), detail: z.string().nullable() }).strict().nullable(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
    submittedAt: Timestamp.nullable(),
    acknowledgedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'QueuedDraft' });
export type QueuedDraft = z.infer<typeof QueuedDraft>;

/** A turn an interjection could go to now (queued or running). */
export const InterjectionTarget = z
  .object({
    identity: SessionTurnIdentity,
    state: TurnState,
    taskTitle: z.string().nullable(),
    /** `supported` only when the turn's backend declared the interjection protocol. */
    interjection: z.enum(['supported', 'unsupported']),
  })
  .strict()
  .meta({ id: 'InterjectionTarget' });
export type InterjectionTarget = z.infer<typeof InterjectionTarget>;

export const DraftQueue = z
  .object({
    sessionId: Uuid,
    /** The session's message revision (a queued message is sent after it). */
    sessionRevision: z.number().int().min(0),
    /** The personal queue's revision (0 before the first draft). */
    revision: z.number().int().min(0),
    limit: z.number().int().positive(),
    items: z.array(QueuedDraft),
    targets: z.array(InterjectionTarget),
  })
  .strict()
  .meta({ id: 'DraftQueue' });
export type DraftQueue = z.infer<typeof DraftQueue>;

const PayloadFields = {
  body: Body,
  deliveryMode: DraftDeliveryMode,
  target: SessionTurnIdentity.nullable().optional(),
  command: TurnCommand.nullable().optional(),
  pins: z.array(TurnPinInput).max(10).optional(),
};

function coherent(
  v: {
    deliveryMode?: DraftDeliveryMode | undefined;
    target?: SessionTurnIdentity | null | undefined;
    command?: TurnCommand | null | undefined;
    pins?: TurnPinInput[] | undefined;
  },
  ctx: z.RefinementCtx,
) {
  if (v.deliveryMode === 'interject' && !v.target)
    ctx.addIssue({ code: 'custom', path: ['target'], message: 'Name the turn to interject into' });
  if (v.deliveryMode === 'interject' && v.command)
    ctx.addIssue({ code: 'custom', path: ['command'], message: 'An interjection has no command' });
  if (v.deliveryMode === 'queue' && v.target)
    ctx.addIssue({
      code: 'custom',
      path: ['target'],
      message: 'Only an interjection names a turn',
    });
  if (v.pins?.length && !v.command)
    ctx.addIssue({ code: 'custom', path: ['pins'], message: 'Files are pinned to a command' });
}

export const DraftQueueCreate = z
  .object({
    /** Chosen by the client and kept across retries: one draft per send ID. */
    clientSendId: Uuid,
    /** The queue's revision as the client last read it. */
    expectedRevision: z.number().int().min(0),
    ...PayloadFields,
  })
  .strict()
  .superRefine(coherent)
  .meta({ id: 'DraftQueueCreate' });
export type DraftQueueCreate = z.infer<typeof DraftQueueCreate>;

/** If-Match: the draft's revision. Only an unsent draft (queued or failed) changes. */
export const DraftQueueUpdate = z
  .object({
    body: Body.optional(),
    deliveryMode: DraftDeliveryMode.optional(),
    target: SessionTurnIdentity.nullable().optional(),
    command: TurnCommand.nullable().optional(),
    pins: z.array(TurnPinInput).max(10).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Change at least one field')
  .meta({ id: 'DraftQueueUpdate' });
export type DraftQueueUpdate = z.infer<typeof DraftQueueUpdate>;

export const DraftQueueOrder = z
  .object({
    expectedRevision: z.number().int().min(0),
    /** Every unsent draft of the queue, exactly once, in the new order. */
    order: z
      .array(Uuid)
      .max(DRAFT_QUEUE_MAX)
      .refine((ids) => new Set(ids).size === ids.length, 'List each draft once'),
  })
  .strict()
  .meta({ id: 'DraftQueueOrder' });
export type DraftQueueOrder = z.infer<typeof DraftQueueOrder>;

export const DraftQueueSubmit = z
  .object({
    /** The draft's revision as reviewed. */
    expectedRevision: z.number().int().min(0),
    /** For a queued send: the session's message revision as the person last read it. */
    sessionRevision: z.number().int().min(0).optional(),
    /** For a queued command: the 14c review it is confirmed against. */
    effectDigest: Digest.optional(),
  })
  .strict()
  .meta({ id: 'DraftQueueSubmit' });
export type DraftQueueSubmit = z.infer<typeof DraftQueueSubmit>;

export const QueuedDraftResult = z
  .object({ draft: QueuedDraft, queueRevision: z.number().int().min(0), replayed: z.boolean() })
  .strict()
  .meta({ id: 'QueuedDraftResult' });
export type QueuedDraftResult = z.infer<typeof QueuedDraftResult>;

/** `POST …/turns/{turnId}/interjections`: the turn's identity as the client saw it. */
export const InterjectionCreate = z
  .object({ clientSendId: Uuid, body: Body, runId: Uuid, toolRevision: Digest })
  .strict()
  .meta({ id: 'InterjectionCreate' });
export type InterjectionCreate = z.infer<typeof InterjectionCreate>;

/** What a turn's backend receives (signed run envelope). */
export const RunInterjection = z
  .object({
    id: Uuid,
    sessionId: Uuid,
    turnId: Uuid,
    clientSendId: Uuid,
    body: z.string(),
    payloadDigest: Digest,
    submittedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'RunInterjection' });
export type RunInterjection = z.infer<typeof RunInterjection>;

export const RunInterjectionList = z
  .object({
    runId: Uuid,
    protocol: z.literal(INTERJECTION_PROTOCOL),
    items: z.array(RunInterjection),
  })
  .strict()
  .meta({ id: 'RunInterjectionList' });
export type RunInterjectionList = z.infer<typeof RunInterjectionList>;

export const RunInterjectionAcknowledge = z
  .object({
    payloadDigest: Digest,
    outcome: z.enum(['delivered', 'rejected']),
    reason: z.string().max(INTERJECTION_REASON_MAX).nullable().optional(),
  })
  .strict()
  .refine((v) => v.outcome === 'rejected' || v.reason == null, {
    path: ['reason'],
    message: 'Only a refusal carries a reason',
  })
  .meta({ id: 'RunInterjectionAcknowledge' });
export type RunInterjectionAcknowledge = z.infer<typeof RunInterjectionAcknowledge>;

export const RunInterjectionAcknowledgement = z
  .object({
    id: Uuid,
    runId: Uuid,
    state: QueuedDraftState,
    acknowledgementId: Uuid.nullable(),
    acknowledgedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'RunInterjectionAcknowledgement' });
export type RunInterjectionAcknowledgement = z.infer<typeof RunInterjectionAcknowledgement>;

/** Unsent drafts: the ones a person edits, reorders and clears. */
export const isUnsent = (d: Pick<QueuedDraft, 'state'>) =>
  d.state === 'queued' || d.state === 'failed';
