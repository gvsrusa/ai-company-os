import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { TurnState } from './session-turns.js';

/**
 * Cowork 14e (docs/design/cowork/BATCH6.md §14e, ADR-0243): command-bound authority for one
 * session turn — structured questions, invocation decisions and named command stops.
 *
 * The run (its signed envelope as bearer) is the only source of requests, commands, receipts and
 * invocation uses. A person with decision authority on the turn (its starter, or the session's
 * owner or a manager, with `approval.decide`) answers or declines a question, allows or denies an
 * invocation, or requests a stop where the backend advertised one. Each request resolves once,
 * bound to its `requestDigest`; a changed argument, policy or target is a new request. An allow
 * is used once, at effect time, after grants, spend and the run's effect fence are rechecked.
 * A stop request alone never reads as stopped: only the run's `terminated` receipt does.
 */

export const DECISION_PROMPT_MAX = 2000;
export const DECISION_OPTIONS_MAX = 20;
export const DECISION_TEXT_MAX = 4000;
export const DECISION_EXPIRY_MIN_SECONDS = 30;
export const DECISION_EXPIRY_MAX_SECONDS = 86_400;

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const OptionId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const Expiry = z.number().int().min(DECISION_EXPIRY_MIN_SECONDS).max(DECISION_EXPIRY_MAX_SECONDS);

export const QuestionMode = z.enum(['single', 'multiple', 'text']);
export type QuestionMode = z.infer<typeof QuestionMode>;

export const QuestionOption = z
  .object({ id: OptionId, label: z.string().trim().min(1).max(200) })
  .strict();
export type QuestionOption = z.infer<typeof QuestionOption>;

export const InvocationConsequences = z
  .object({ allow: z.string().trim().min(1).max(500), deny: z.string().trim().min(1).max(500) })
  .strict();

/** Run side: `POST /v1/agent-runs/{runId}/session-decisions`. */
export const SessionQuestionAsk = z
  .object({
    clientRequestId: Uuid,
    kind: z.literal('question'),
    expiresInSeconds: Expiry,
    prompt: z.string().trim().min(1).max(DECISION_PROMPT_MAX),
    mode: QuestionMode,
    options: z.array(QuestionOption).max(DECISION_OPTIONS_MAX).optional(),
    minSelections: z.number().int().min(0).max(DECISION_OPTIONS_MAX).optional(),
    maxSelections: z.number().int().min(1).max(DECISION_OPTIONS_MAX).optional(),
    maxLength: z.number().int().min(1).max(DECISION_TEXT_MAX).optional(),
  })
  .strict()
  .superRefine((q, ctx) => {
    const n = q.options?.length ?? 0;
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    if (new Set(q.options?.map((o) => o.id)).size !== n)
      issue('options', 'Option ids must be distinct');
    if (q.mode === 'text') {
      if (n > 0) issue('options', 'A text question has no options');
      if (q.minSelections !== undefined || q.maxSelections !== undefined)
        issue('maxSelections', 'A text question selects no options');
      return;
    }
    if (n < 2) issue('options', 'A choice needs at least 2 options');
    if (q.maxLength !== undefined) issue('maxLength', 'Only a text question has a maximum length');
    if (q.mode === 'single' && (q.minSelections !== undefined || q.maxSelections !== undefined))
      issue('maxSelections', 'A single choice selects exactly one option');
    if (q.mode === 'multiple') {
      const lo = q.minSelections ?? 1;
      const hi = q.maxSelections ?? Math.max(n, 1);
      if (lo > hi || hi > Math.max(n, 1))
        issue('maxSelections', 'Expected minSelections <= maxSelections <= the number of options');
    }
  });

export const SessionInvocationAsk = z
  .object({
    clientRequestId: Uuid,
    kind: z.literal('invocation'),
    expiresInSeconds: Expiry,
    /** The run's tool call sequence this decision gates. */
    toolSeq: z.number().int().min(0),
    tool: z.string().trim().min(1).max(128),
    /** Shown to the decider; never the secret values themselves. */
    argumentsRedacted: z.record(z.string(), z.unknown()),
    /** Canonical digest of the actual arguments; a use must present the same digest. */
    argumentsDigest: Digest,
    /** The turn's effective-tool revision (14c `toolRevision`). */
    toolRevision: Digest,
    destination: z.string().trim().min(1).max(300),
    scope: z.string().trim().min(1).max(300),
    consequences: InvocationConsequences,
  })
  .strict();

export const SessionDecisionAsk = z.union([SessionQuestionAsk, SessionInvocationAsk]);
export type SessionDecisionAsk = z.infer<typeof SessionDecisionAsk>;

export const DecisionStatus = z.enum([
  'pending',
  'answered',
  'declined',
  'allowed',
  'denied',
  'expired',
  'closed',
]);
export type DecisionStatus = z.infer<typeof DecisionStatus>;

/** Run side: how a request stands (`GET …/session-decisions/{requestId}`, and on create). */
export const SessionDecisionRequestState = z
  .object({
    id: Uuid,
    kind: z.enum(['question', 'invocation']),
    requestDigest: Digest,
    authorityRevision: Digest.nullable(),
    expiresAt: Timestamp,
    status: DecisionStatus,
    answer: z.record(z.string(), z.unknown()).nullable(),
    used: z.boolean(),
  })
  .strict();
export type SessionDecisionRequestState = z.infer<typeof SessionDecisionRequestState>;

/** Run side: consume an allow, once, at effect time. */
export const SessionInvocationUse = z
  .object({ argumentsDigest: Digest, toolRevision: Digest })
  .strict();
export const SessionInvocationUsed = z
  .object({ result: z.literal('authorized'), requestId: Uuid, argumentsDigest: Digest })
  .strict();

/** Run side: a named command instance and the stop capability its backend actually has. */
export const SessionCommandRegister = z
  .object({
    clientRequestId: Uuid,
    instanceId: z.string().trim().min(1).max(128),
    generation: z.number().int().min(1),
    name: z.string().trim().min(1).max(200),
    stopSupported: z.boolean(),
  })
  .strict();
export const CommandReceiptKind = z.enum([
  'acknowledged',
  'terminated',
  'already_terminal',
  'unknown',
  'exited',
]);
export type CommandReceiptKind = z.infer<typeof CommandReceiptKind>;
export const SessionCommandReceipt = z
  .object({
    generation: z.number().int().min(1),
    kind: CommandReceiptKind,
    exitCode: z.number().int().nullable().optional(),
    detail: z.string().max(500).nullable().optional(),
  })
  .strict()
  .refine((r) => r.exitCode == null || r.kind === 'exited', {
    path: ['exitCode'],
    message: 'An exit code is only reported on an exit',
  });
export const SessionCommandRecord = z
  .object({
    id: Uuid,
    instanceId: z.string(),
    generation: z.number().int().min(1),
    name: z.string(),
    stopSupported: z.boolean(),
    requestDigest: Digest,
    stopRequested: z.boolean(),
    receipts: z.array(CommandReceiptKind),
  })
  .strict();
export const SessionCommandStops = z
  .object({
    items: z.array(
      z
        .object({
          commandId: Uuid,
          instanceId: z.string(),
          generation: z.number().int().min(1),
          requestedAt: Timestamp,
        })
        .strict(),
    ),
  })
  .strict();

const ResponseView = z
  .object({
    actorId: Uuid,
    disposition: z.enum(['answered', 'declined', 'allowed', 'denied']),
    answer: z
      .object({ optionIds: z.array(OptionId).optional(), text: z.string().optional() })
      .strict()
      .nullable(),
    decidedAt: Timestamp,
  })
  .strict();

const RequestBase = {
  id: Uuid,
  runId: Uuid,
  /** The turn-event sequence of its `activity` event (the card's place in the stream). */
  anchorSequence: z.number().int().positive().nullable(),
  requestDigest: Digest,
  createdAt: Timestamp,
  expiresAt: Timestamp,
  status: DecisionStatus,
  response: ResponseView.nullable(),
  canDecide: z.boolean(),
};

export const TurnQuestion = z
  .object({
    ...RequestBase,
    kind: z.literal('question'),
    prompt: z.string(),
    mode: QuestionMode,
    options: z.array(QuestionOption),
    minSelections: z.number().int().nullable(),
    maxSelections: z.number().int().nullable(),
    maxLength: z.number().int().nullable(),
  })
  .strict();
export type TurnQuestion = z.infer<typeof TurnQuestion>;

export const TurnInvocation = z
  .object({
    ...RequestBase,
    kind: z.literal('invocation'),
    toolSeq: z.number().int().min(0),
    tool: z.string(),
    argumentsRedacted: z.record(z.string(), z.unknown()),
    argumentsDigest: Digest,
    toolRevision: Digest,
    destination: z.string(),
    scope: z.string(),
    consequences: InvocationConsequences,
    authorityRevision: Digest,
    usedAt: Timestamp.nullable(),
  })
  .strict();
export type TurnInvocation = z.infer<typeof TurnInvocation>;

export const CommandStopStatus = z.enum([
  'none',
  'unsupported',
  'requested',
  'acknowledged',
  'terminated',
  'already_terminal',
  'unknown',
]);
export type CommandStopStatus = z.infer<typeof CommandStopStatus>;

export const TurnCommandInstance = z
  .object({
    id: Uuid,
    runId: Uuid,
    anchorSequence: z.number().int().positive().nullable(),
    instanceId: z.string(),
    generation: z.number().int().min(1),
    name: z.string(),
    stopSupported: z.boolean(),
    startedAt: Timestamp,
    state: z.enum(['running', 'ended']),
    ending: z.enum(['terminated', 'already_terminal', 'exited']).nullable(),
    stopStatus: CommandStopStatus,
    stopRequest: z.object({ actorId: Uuid, requestedAt: Timestamp }).strict().nullable(),
    receipts: z.array(
      z
        .object({
          kind: CommandReceiptKind,
          exitCode: z.number().int().nullable(),
          detail: z.string().nullable(),
          at: Timestamp,
        })
        .strict(),
    ),
    canStop: z.boolean(),
  })
  .strict();
export type TurnCommandInstance = z.infer<typeof TurnCommandInstance>;

/** `GET /v1/cowork-sessions/{sessionId}/turns/{turnId}/decisions`. */
export const TurnDecisions = z
  .object({
    sessionId: Uuid,
    turnId: Uuid,
    runId: Uuid,
    turnState: TurnState,
    canDecide: z.boolean(),
    questions: z.array(TurnQuestion),
    invocations: z.array(TurnInvocation),
    commands: z.array(TurnCommandInstance),
  })
  .strict();
export type TurnDecisions = z.infer<typeof TurnDecisions>;

/** People's writes. `clientDecisionId` makes a retry return the original result. */
export const QuestionAnswer = z
  .object({
    clientDecisionId: Uuid,
    requestDigest: Digest,
    optionIds: z.array(OptionId).max(DECISION_OPTIONS_MAX).optional(),
    text: z.string().trim().min(1).max(DECISION_TEXT_MAX).optional(),
  })
  .strict()
  .refine((a) => (a.optionIds === undefined) !== (a.text === undefined), {
    message: 'Answer with optionIds or with text',
  });
export type QuestionAnswer = z.infer<typeof QuestionAnswer>;
export const QuestionDecline = z.object({ clientDecisionId: Uuid, requestDigest: Digest }).strict();
export const InvocationDecision = z
  .object({ clientDecisionId: Uuid, requestDigest: Digest, decision: z.enum(['allow', 'deny']) })
  .strict();
export type InvocationDecision = z.infer<typeof InvocationDecision>;
export const CommandStopRequest = z
  .object({ clientDecisionId: Uuid, generation: z.number().int().min(1) })
  .strict();
export type CommandStopRequest = z.infer<typeof CommandStopRequest>;

export const DecisionOutcome = z
  .object({ result: z.enum(['recorded', 'replayed']), decisions: TurnDecisions })
  .strict();
export type DecisionOutcome = z.infer<typeof DecisionOutcome>;

/** The turn-event `activity` types 14e commits (a refresh cue and a card anchor). */
export const DECISION_ACTIVITY_TYPES = [
  'QUESTION_REQUESTED',
  'QUESTION_ANSWERED',
  'QUESTION_DECLINED',
  'INVOCATION_DECISION_REQUESTED',
  'INVOCATION_ALLOWED',
  'INVOCATION_DENIED',
  'INVOCATION_USED',
  'COMMAND_STARTED',
  'COMMAND_STOP_REQUESTED',
  'COMMAND_STOP_ACKNOWLEDGED',
  'COMMAND_TERMINATED',
  'COMMAND_ALREADY_TERMINAL',
  'COMMAND_STOP_UNKNOWN',
  'COMMAND_EXITED',
] as const;

/** Whether a turn's decisions still need attention (something pending or a command running). */
export function decisionsLive(d: TurnDecisions): boolean {
  return (
    (d.turnState === 'queued' || d.turnState === 'running') &&
    (d.questions.some((q) => q.status === 'pending') ||
      d.invocations.some((i) => i.status === 'pending') ||
      d.commands.some((c) => c.state === 'running'))
  );
}
