import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { CoworkSession, SESSION_BODY_MAX, SessionMessage } from './cowork-sessions.js';

/**
 * Cowork 14c (docs/design/cowork/BATCH5.md §14c, ADR-0237): compose a governed live turn and
 * resume its ordered events.
 *
 * An ordinary message append still runs nothing. A turn is the one executable path out of a
 * session: the person reviews an eligible command (today `/run`: one governed run of a ready task
 * of the session's project by one AI employee), sees its scope, effect and maximum charge, and
 * confirms exactly that review (`effectDigest`). The message, the turn and the run's dispatch
 * intent are committed together; a retry with the same `clientSendId` returns the same turn.
 *
 * Three counters stay separate: the session's message `revision` (append precondition), its
 * shared `metadataRevision` (14b) and a turn's event `sequence` (the stream cursor's position).
 *
 * Frozen for 07d: `SessionTurnIdentity` (session, turn, run, effective-tool revision) and the
 * opaque stream cursor bound to one caller, session and turn.
 */

export const TURN_PINS_MAX = 10;
export const TURN_ENTRY_ID_MAX = 128;
export const TURN_EVENTS_PAGE_MAX = 200;
export const TURN_PROJECTION_MAX = 1000;
/** A stream cursor older than this answers `cursorExpired`. */
export const TURN_CURSOR_TTL_SECONDS = 15 * 60;

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);

export const TurnCommandName = z.enum(['run']);
export type TurnCommandName = z.infer<typeof TurnCommandName>;

/** `/run`: one governed run of a ready task by one AI employee, optionally linked to a plan. */
export const TurnCommand = z
  .object({
    name: TurnCommandName,
    taskId: Uuid,
    agentId: Uuid,
    /** Links the turn to this plan draft's current revision (pinned at review). */
    planDraftId: Uuid.nullable().optional(),
  })
  .strict()
  .meta({ id: 'TurnCommand' });
export type TurnCommand = z.infer<typeof TurnCommand>;

/** An `@` mention: one file of the latest listing of a folder root granted to the project. */
export const TurnPinInput = z
  .object({
    rootHandle: Uuid,
    manifestId: Uuid,
    entryId: z.string().min(1).max(TURN_ENTRY_ID_MAX),
  })
  .strict()
  .meta({ id: 'TurnPinInput' });
export type TurnPinInput = z.infer<typeof TurnPinInput>;

/** A pin as it stands now: `unavailable` once the grant, root, installation or listing is gone. */
export const TurnPin = TurnPinInput.extend({
  state: z.enum(['qualified', 'unavailable']),
  label: z.string().nullable(),
  path: z.string().nullable(),
})
  .strict()
  .meta({ id: 'TurnPin' });
export type TurnPin = z.infer<typeof TurnPin>;

const Pins = z
  .array(TurnPinInput)
  .max(TURN_PINS_MAX)
  .refine(
    (ps) =>
      new Set(ps.map((p) => `${p.rootHandle}:${p.manifestId}:${p.entryId}`)).size === ps.length,
    'The same file is pinned twice',
  );

export const TurnAction = z
  .object({
    name: TurnCommandName,
    /** What the person types: `/run`. */
    usage: z.string(),
    label: z.string(),
    description: z.string(),
    scope: z.literal('project'),
    eligible: z.boolean(),
    /** Why the caller cannot use it here, when not eligible. */
    reason: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'TurnAction' });
export type TurnAction = z.infer<typeof TurnAction>;

/** A prompt suggestion: opening it fills the draft, which the person edits before sending. */
export const TurnSuggestion = z
  .object({
    id: z.string(),
    text: z.string().min(1).max(SESSION_BODY_MAX),
    command: z.object({ name: TurnCommandName, taskId: Uuid }).strict(),
  })
  .strict()
  .meta({ id: 'TurnSuggestion' });
export type TurnSuggestion = z.infer<typeof TurnSuggestion>;

export const TurnActions = z
  .object({
    sessionId: Uuid,
    revision: z.number().int().min(0),
    role: z.enum(['owner', 'manager', 'participant']).nullable(),
    actions: z.array(TurnAction),
    /** Ready tasks of the session's project. */
    tasks: z.array(z.object({ id: Uuid, title: z.string() }).strict()),
    /** Active AI employees of the company. */
    employees: z.array(z.object({ id: Uuid, name: z.string() }).strict()),
    /** Plan drafts of the project a turn can link to (their current revision). */
    plans: z.array(
      z.object({ id: Uuid, version: z.number().int().positive(), title: z.string() }).strict(),
    ),
    suggestions: z.array(TurnSuggestion),
    /** The caller's own earlier messages in this session, newest first. Never anyone else's. */
    inputHistory: z.array(z.string()),
  })
  .strict()
  .meta({ id: 'TurnActions' });
export type TurnActions = z.infer<typeof TurnActions>;

export const TurnPreviewRequest = z
  .object({ command: TurnCommand, pins: Pins.optional() })
  .strict()
  .meta({ id: 'TurnPreviewRequest' });
export type TurnPreviewRequest = z.infer<typeof TurnPreviewRequest>;

export const TurnEffect = z
  .object({
    action: TurnCommandName,
    description: z.string(),
    scope: z
      .object({
        companyId: Uuid,
        projectId: Uuid,
        taskId: Uuid,
        taskTitle: z.string(),
        agentId: Uuid,
        agentName: z.string(),
      })
      .strict(),
    /** The most the run may charge, in micro-dollars (the execution policy's cost budget). */
    maximumChargeMicros: z.number().int().min(0),
    effectiveTools: z.array(z.string()),
    toolRevision: Digest,
    modelRoutes: z.array(z.string()),
    plan: z
      .object({ planDraftId: Uuid, version: z.number().int().positive(), title: z.string() })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'TurnEffect' });
export type TurnEffect = z.infer<typeof TurnEffect>;

export const TurnPreview = z
  .object({
    sessionId: Uuid,
    /** The message revision the confirmation must send as `expectedRevision`. */
    sessionRevision: z.number().int().min(0),
    startable: z.boolean(),
    refusal: z
      .object({ status: z.number().int(), code: z.string(), detail: z.string() })
      .strict()
      .nullable(),
    effect: TurnEffect,
    pins: z.array(TurnPin),
    /** Binds the confirmation to exactly this review. */
    effectDigest: Digest,
  })
  .strict()
  .meta({ id: 'TurnPreview' });
export type TurnPreview = z.infer<typeof TurnPreview>;

export const TurnCreate = z
  .object({
    /** Chosen by the client and kept across retries: one dispatch per authorized send. */
    clientSendId: Uuid,
    expectedRevision: z.number().int().min(0),
    body: z
      .string()
      .max(SESSION_BODY_MAX)
      .refine((s) => s.trim().length > 0, 'Write a message before sending it'),
    command: TurnCommand,
    pins: Pins.optional(),
    effectDigest: Digest,
  })
  .strict()
  .meta({ id: 'TurnCreate' });
export type TurnCreate = z.infer<typeof TurnCreate>;

export const TurnState = z.enum(['queued', 'running', 'completed', 'failed', 'cancelled']);
export type TurnState = z.infer<typeof TurnState>;

/** Frozen for 07d: the identity of one turn and the revision of its effective tool set. */
export const SessionTurnIdentity = z
  .object({ sessionId: Uuid, turnId: Uuid, runId: Uuid, toolRevision: Digest })
  .strict()
  .meta({ id: 'SessionTurnIdentity' });
export type SessionTurnIdentity = z.infer<typeof SessionTurnIdentity>;

export const SessionTurnSummary = z
  .object({
    id: Uuid,
    sessionId: Uuid,
    messageId: Uuid,
    messageSequence: z.number().int().positive(),
    actorId: Uuid,
    clientSendId: Uuid,
    command: TurnCommandName,
    runId: Uuid,
    taskId: Uuid,
    agentId: Uuid,
    /** The exact plan revision the turn was reviewed with. */
    plan: z.object({ planDraftId: Uuid, version: z.number().int().positive() }).strict().nullable(),
    maximumChargeMicros: z.number().int().min(0),
    effectiveTools: z.array(z.string()),
    toolRevision: Digest,
    effectDigest: Digest,
    state: TurnState,
    /** The last projected event's sequence (0 before any). */
    lastEventSequence: z.number().int().min(0),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'SessionTurnSummary' });
export type SessionTurnSummary = z.infer<typeof SessionTurnSummary>;

export const SessionTurn = SessionTurnSummary.extend({ pins: z.array(TurnPin) })
  .strict()
  .meta({ id: 'SessionTurn' });
export type SessionTurn = z.infer<typeof SessionTurn>;

export const TurnCreated = z
  .object({
    turn: SessionTurn,
    message: SessionMessage,
    session: CoworkSession,
    replayed: z.boolean(),
  })
  .strict()
  .meta({ id: 'TurnCreated' });
export type TurnCreated = z.infer<typeof TurnCreated>;

export const SessionTurnList = z
  .object({ sessionId: Uuid, items: z.array(SessionTurnSummary) })
  .strict()
  .meta({ id: 'SessionTurnList' });
export type SessionTurnList = z.infer<typeof SessionTurnList>;

const EventBase = {
  /** Turn order: gap-free, server-allocated. */
  sequence: z.number().int().positive(),
  /** Stable per source event (`run_event:<id>` or `plan:<id>:<version>`); never repeated. */
  sourceEventId: z.string().min(1),
  /** Server time of the source event. */
  occurredAt: Timestamp,
};

export const TurnEvent = z
  .discriminatedUnion('kind', [
    z
      .object({
        ...EventBase,
        kind: z.literal('state'),
        state: z.enum(['queued', 'running', 'budget_exhausted']),
      })
      .strict(),
    z
      .object({
        ...EventBase,
        kind: z.literal('model'),
        state: z.enum(['requested', 'completed', 'failed', 'fallback']),
        detail: z.string().optional(),
      })
      .strict(),
    /** The text one model step produced (at most 500 characters, then `…`). */
    z
      .object({ ...EventBase, kind: z.literal('text'), text: z.string(), truncated: z.boolean() })
      .strict(),
    z
      .object({
        ...EventBase,
        kind: z.literal('tool'),
        /** The request this state belongs to (all states of one invocation share it). */
        invocation: z.number().int().nullable(),
        tool: z.string(),
        state: z.enum(['requested', 'allowed', 'rejected', 'succeeded', 'failed']),
        detail: z.string(),
      })
      .strict(),
    z
      .object({
        ...EventBase,
        kind: z.literal('plan'),
        planDraftId: Uuid,
        version: z.number().int().positive(),
      })
      .strict(),
    z
      .object({
        ...EventBase,
        kind: z.literal('terminal'),
        outcome: z.enum(['completed', 'failed', 'cancelled']),
      })
      .strict(),
    z.object({ ...EventBase, kind: z.literal('activity'), type: z.string() }).strict(),
  ])
  .meta({ id: 'TurnEvent' });
export type TurnEvent = z.infer<typeof TurnEvent>;

/**
 * - `live`: more may follow; continue with `cursor`.
 * - `terminal`: the run ended and every event was delivered.
 * - `interrupted`: the run ended without a terminal event reaching this turn.
 * - `unavailable`: the caller can no longer see the turn's task or run; delivery stopped.
 * - `cursorExpired`: reload the turn (its durable projection) and continue from there.
 */
export const TurnStreamResult = z.enum([
  'live',
  'terminal',
  'interrupted',
  'unavailable',
  'cursorExpired',
]);
export type TurnStreamResult = z.infer<typeof TurnStreamResult>;

export const TurnRun = z
  .object({
    state: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']),
    outcome: z.string().nullable(),
    /** The run's final answer, once it has one. */
    output: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'TurnRun' });
export type TurnRun = z.infer<typeof TurnRun>;

export const TurnDetail = z
  .object({
    turn: SessionTurn,
    /** The durable projection from the start (at most 1000 events). */
    events: z.array(TurnEvent).max(TURN_PROJECTION_MAX),
    result: TurnStreamResult,
    /** Continues after the last event shown; null once delivery is cut off. */
    cursor: z.string().nullable(),
    run: TurnRun.nullable(),
  })
  .strict()
  .meta({ id: 'TurnDetail' });
export type TurnDetail = z.infer<typeof TurnDetail>;

export const TurnEventsQuery = z
  .object({
    /** From a previous page or the detail; bound to this caller, session and turn. */
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(TURN_EVENTS_PAGE_MAX).default(100),
  })
  .strict()
  .meta({ id: 'TurnEventsQuery' });
export type TurnEventsQuery = z.infer<typeof TurnEventsQuery>;

export const TurnEventPage = z
  .object({
    sessionId: Uuid,
    turnId: Uuid,
    turnState: TurnState,
    lastSequence: z.number().int().min(0),
    result: TurnStreamResult,
    items: z.array(TurnEvent).max(TURN_EVENTS_PAGE_MAX),
    cursor: z.string().nullable(),
    /** 08c: the turn's usage watermark; refetch `…/usage` when it differs from the one shown. */
    usageWatermark: Digest.nullable().optional(),
  })
  .strict()
  .meta({ id: 'TurnEventPage' });
export type TurnEventPage = z.infer<typeof TurnEventPage>;

/**
 * Adds a page to the events already shown: by sequence, never twice, in order. A replayed or
 * overlapping page changes nothing it already holds.
 */
export function mergeTurnEvents(shown: readonly TurnEvent[], page: readonly TurnEvent[]) {
  const bySeq = new Map<number, TurnEvent>();
  for (const e of shown) bySeq.set(e.sequence, e);
  for (const e of page) if (!bySeq.has(e.sequence)) bySeq.set(e.sequence, e);
  return [...bySeq.values()].sort((a, b) => a.sequence - b.sequence);
}

/** The latest state of each tool invocation, in the order the invocations were requested. */
export function toolCards(events: readonly TurnEvent[]) {
  const cards = new Map<string, Extract<TurnEvent, { kind: 'tool' }>>();
  for (const e of events)
    if (e.kind === 'tool') cards.set(`${e.tool}:${e.invocation ?? e.sequence}`, e);
  return [...cards.values()];
}

/**
 * Whole-turn copy: exactly what the turn shows, as plain text: the prompt, each step's text, each
 * tool's latest state, the linked plan revision and the final answer. Nothing hidden is copied.
 */
export function turnCopyText(input: {
  prompt: string;
  events: readonly TurnEvent[];
  output: string | null;
}): string {
  const lines: string[] = [`You: ${input.prompt}`];
  const tools = new Map(toolCards(input.events).map((c) => [c.sequence, c]));
  for (const e of input.events) {
    if (e.kind === 'text') lines.push(e.text);
    else if (e.kind === 'plan') lines.push(`Plan revision ${e.version} (${e.planDraftId})`);
    else if (e.kind === 'tool' && tools.has(e.sequence))
      lines.push(`[${e.tool}: ${e.state}]${e.detail ? ` ${e.detail}` : ''}`);
    else if (e.kind === 'terminal') lines.push(`Run ${e.outcome}.`);
  }
  if (input.output) lines.push(input.output);
  return lines.join('\n\n');
}
