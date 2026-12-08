import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { RoutineFold, RoutineMissedTrigger, RoutineTimeZone } from './oneshot-routines.js';
import {
  RECURRENCE_MAX_CUMULATIVE_MICROS,
  RECURRENCE_MAX_OCCURRENCE_MICROS,
  RecurringOccurrence,
  RecurringRoutinePreview,
  RecurringRoutineSummary,
  RoutineCronExpression,
} from './routine-recurrence.js';
import { SkillChatMessageSelection, SKILL_CHAT_DRAFT_LIMITS } from './skill-chat-drafts.js';

/**
 * Cowork 19c (docs/design/cowork/BATCH6.md §19c, ADR-0231 addendum 2): create routines of a
 * conversation from schedule presets or selected history, and run one approved recurrence now.
 *
 * A preset (catalog revision 1) is product content that yields a five-field cron expression; the
 * expression is what 19b previews, approves and stores, and the preset id, revision and
 * parameters are recorded as provenance. A history-derived routine also records the ordered
 * references to the selected messages (id, sequence, content digest, redactions) — never their
 * text — using 06c's selection and redaction contract. A conversation may hold many routines,
 * each with its own revisions, authority, caps and ledger. Routine authority (draft, enabled,
 * paused, ended, cancelled) is separate from each occurrence's state, and every occurrence has an
 * origin: `scheduled`, `catch_up` (a scheduled occurrence fired late as its window's one
 * catch-up) or `manual` (Run now). A manual occurrence never moves the next trigger.
 */
export const ROUTINE_PRESET_REVISION = 1;
export const RoutinePresetId = z.enum(['hourly', 'daily', 'weekdays', 'weekly', 'custom']);
export type RoutinePresetId = z.infer<typeof RoutinePresetId>;

export const RoutinePreset = z
  .object({
    id: RoutinePresetId,
    revision: z.number().int().min(1),
    title: z.string(),
    description: z.string(),
    parameters: z.array(z.enum(['minute', 'time', 'weekday', 'expression'])),
  })
  .strict()
  .meta({ id: 'RoutinePreset' });

/** `GET /v1/companies/{companyId}/routine-presets`. */
export const RoutinePresetList = z
  .object({ companyId: Uuid, revision: z.number().int().min(1), items: z.array(RoutinePreset) })
  .strict()
  .meta({ id: 'RoutinePresetList' });
export type RoutinePresetList = z.infer<typeof RoutinePresetList>;

/** A 24-hour wall time in the routine's zone. */
export const RoutinePresetTime = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/);
const Revision = z.literal(ROUTINE_PRESET_REVISION);

/** The chosen preset and its parameters. */
export const RoutinePresetChoice = z
  .discriminatedUnion('presetId', [
    z
      .object({
        presetId: z.literal('hourly'),
        presetRevision: Revision,
        minute: z.number().int().min(0).max(59),
      })
      .strict(),
    z
      .object({ presetId: z.literal('daily'), presetRevision: Revision, time: RoutinePresetTime })
      .strict(),
    z
      .object({
        presetId: z.literal('weekdays'),
        presetRevision: Revision,
        time: RoutinePresetTime,
      })
      .strict(),
    z
      .object({
        presetId: z.literal('weekly'),
        presetRevision: Revision,
        /** 0 (Sunday) to 6 (Saturday). */
        weekday: z.number().int().min(0).max(6),
        time: RoutinePresetTime,
      })
      .strict(),
    z
      .object({
        presetId: z.literal('custom'),
        presetRevision: Revision,
        expression: RoutineCronExpression,
      })
      .strict(),
  ])
  .meta({ id: 'RoutinePresetChoice' });
export type RoutinePresetChoice = z.infer<typeof RoutinePresetChoice>;

/** Selected, redacted messages of this conversation (06c's contract). */
export const RoutineHistorySelection = z
  .object({
    messages: z
      .array(SkillChatMessageSelection)
      .min(1)
      .max(SKILL_CHAT_DRAFT_LIMITS.messages)
      .refine((ms) => new Set(ms.map((m) => m.messageId.toLowerCase())).size === ms.length, {
        message: 'each message is selected once',
      }),
  })
  .strict()
  .meta({ id: 'RoutineHistorySelection' });

/** The conversation is the one in the path, so continuing context names no session. */
export const RoutineDraftContext = z.union([
  z.object({ kind: z.literal('fresh') }).strict(),
  z.object({ kind: z.literal('continuing'), boundary: z.literal('latest') }).strict(),
  z
    .object({
      kind: z.literal('continuing'),
      boundary: z.literal('pinned'),
      pinnedRevision: z.number().int().min(0),
    })
    .strict(),
]);

const DraftShape = {
  agentId: Uuid,
  title: z.string().trim().min(1).max(200),
  /** Omitted with a history selection: the selected, redacted passages seed it. */
  instruction: z.string().trim().min(1).max(8000).optional(),
  preset: RoutinePresetChoice,
  history: RoutineHistorySelection.optional(),
  timeZone: RoutineTimeZone,
  fold: RoutineFold.nullable().optional(),
  endsAt: Timestamp,
  missedTrigger: RoutineMissedTrigger.optional(),
  context: RoutineDraftContext.optional(),
  occurrenceCapMicros: z.number().int().min(0).max(RECURRENCE_MAX_OCCURRENCE_MICROS).optional(),
  cumulativeCapMicros: z.number().int().min(0).max(RECURRENCE_MAX_CUMULATIVE_MICROS).optional(),
};
type DraftLike = {
  instruction?: string | undefined;
  history?: unknown;
  occurrenceCapMicros?: number | undefined;
  cumulativeCapMicros?: number | undefined;
};
const instructionOrHistory = (d: DraftLike) => d.instruction !== undefined || !!d.history;
const capsOrdered = (d: DraftLike) => (d.cumulativeCapMicros ?? 0) >= (d.occurrenceCapMicros ?? 0);

/** `POST /v1/cowork-sessions/{sessionId}/routine-drafts/preview`. */
export const RoutineDraftTerms = z
  .object(DraftShape)
  .strict()
  .refine(instructionOrHistory, { message: 'Write an instruction or select messages' })
  .refine(capsOrdered, { message: 'The cumulative cap must be at least the per-occurrence cap' })
  .meta({ id: 'RoutineDraftTerms' });
export type RoutineDraftTerms = z.infer<typeof RoutineDraftTerms>;

/** `POST /v1/cowork-sessions/{sessionId}/routine-drafts` (Idempotency-Key required). */
export const RoutineDraftApproval = z
  .object({ ...DraftShape, previewBasis: z.string().regex(/^sha256:[0-9a-f]{64}$/) })
  .strict()
  .refine(instructionOrHistory, { message: 'Write an instruction or select messages' })
  .refine(capsOrdered, { message: 'The cumulative cap must be at least the per-occurrence cap' })
  .meta({ id: 'RoutineDraftApproval' });
export type RoutineDraftApproval = z.infer<typeof RoutineDraftApproval>;

const PresetShown = z
  .object({
    id: RoutinePresetId,
    revision: z.number().int(),
    title: z.string(),
    params: z.record(z.string(), z.union([z.string(), z.number()])),
    expression: z.string(),
  })
  .strict();

const MessageReference = z
  .object({
    messageId: Uuid,
    sequence: z.number().int().min(1),
    contentDigest: z.string(),
    redactions: z.array(z.object({ start: z.number().int(), end: z.number().int() }).strict()),
  })
  .strict();

/** What a draft would approve: 19b's preview plus where the terms came from. */
export const RoutineDraftPreview = RecurringRoutinePreview.extend({
  conversation: z.object({ id: Uuid, title: z.string() }).strict(),
  source: z
    .object({
      kind: z.enum(['preset', 'history']),
      preset: PresetShown,
      messages: z.array(MessageReference.extend({ excerpt: z.string() }).strict()).nullable(),
    })
    .strict(),
  /** The instruction was seeded from the selected passages (none was written). */
  instructionSeeded: z.boolean(),
})
  .strict()
  .meta({ id: 'RoutineDraftPreview' });
export type RoutineDraftPreview = z.infer<typeof RoutineDraftPreview>;

export const RoutineSource = z
  .object({
    kind: z.enum(['preset', 'history']),
    preset: z
      .object({
        id: z.string(),
        revision: z.number().int(),
        params: z.record(z.string(), z.union([z.string(), z.number()])),
      })
      .strict(),
    messages: z.array(MessageReference).nullable(),
    digest: z.string(),
  })
  .strict();

/** One routine of the conversation, with what the viewer may do and the bound left. */
export const ConversationRoutine = z
  .object({
    routine: RecurringRoutineSummary,
    /** Null for a routine created outside a conversation's draft flow. */
    source: RoutineSource.nullable(),
    expired: z.boolean(),
    spentMicros: z.number().int().min(0),
    /** The cumulative cap less admitted, outstanding and settled spend ($0 caps: $0 left). */
    remainingMicros: z.number().int().min(0),
    occurrenceCapMicros: z.number().int().min(0),
    canRunNow: z.boolean(),
    canManage: z.boolean(),
  })
  .strict()
  .meta({ id: 'ConversationRoutine' });
export type ConversationRoutine = z.infer<typeof ConversationRoutine>;

/** `GET /v1/cowork-sessions/{sessionId}/routines`, newest first. */
export const ConversationRoutineList = z
  .object({
    session: z.object({ id: Uuid, title: z.string(), companyId: Uuid, projectId: Uuid }).strict(),
    items: z.array(ConversationRoutine),
  })
  .strict()
  .meta({ id: 'ConversationRoutineList' });
export type ConversationRoutineList = z.infer<typeof ConversationRoutineList>;

export const RoutineOccurrenceOrigin = z.enum(['scheduled', 'catch_up', 'manual']);
export type RoutineOccurrenceOrigin = z.infer<typeof RoutineOccurrenceOrigin>;

/** One ledger entry with its origin; `requestedBy` names who ran a manual occurrence. */
export const RoutineLedgerOccurrence = RecurringOccurrence.omit({ decidedBy: true })
  .extend({ origin: RoutineOccurrenceOrigin, requestedBy: Uuid.nullable() })
  .strict()
  .meta({ id: 'RoutineLedgerOccurrence' });
export type RoutineLedgerOccurrence = z.infer<typeof RoutineLedgerOccurrence>;

const NextTrigger = z
  .object({ id: Uuid, dueAt: Timestamp, revision: z.number().int() })
  .strict()
  .nullable();

/** `GET /v1/recurring-routines/{routineId}/occurrences?before=&limit=`, newest first. */
export const RoutineOccurrencePage = z
  .object({
    routineId: Uuid,
    companyId: Uuid,
    authority: z.enum(['draft', 'enabled', 'paused', 'ended', 'cancelled']),
    next: NextTrigger,
    items: z.array(RoutineLedgerOccurrence),
    /** Pass as `before` for the next older page; null on the last page. */
    olderCursor: Uuid.nullable(),
  })
  .strict()
  .meta({ id: 'RoutineOccurrencePage' });
export type RoutineOccurrencePage = z.infer<typeof RoutineOccurrencePage>;

/** `POST /v1/recurring-routines/{routineId}/run-now` (Idempotency-Key required). */
export const RoutineRunNow = z
  .object({ revision: z.number().int().min(1) })
  .strict()
  .meta({ id: 'RoutineRunNow' });
export type RoutineRunNow = z.infer<typeof RoutineRunNow>;

/** The manual occurrence (fired, or denied with why) and the unchanged next trigger. */
export const RoutineRunNowResult = z
  .object({
    routineId: Uuid,
    /** True when this answers an earlier request with the same key. */
    replayed: z.boolean(),
    occurrence: RoutineLedgerOccurrence,
    next: NextTrigger,
  })
  .strict()
  .meta({ id: 'RoutineRunNowResult' });
export type RoutineRunNowResult = z.infer<typeof RoutineRunNowResult>;
