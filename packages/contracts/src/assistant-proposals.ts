import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import {
  ASSISTANT_SUGGESTIONS_MAX,
  AssistantAvatar,
  AssistantEmoji,
  AssistantSuggestion,
  ModelChoice,
  ReasoningChoice,
} from './assistant-defaults.js';

/**
 * Cowork 05c — contextual assistant proposals and roleplay card imports (ADR-0240).
 *
 * A proposal is a reviewed draft change to one destination editor's record, made against the
 * record's exact revision and the dependencies shown with it. It is applied only by the editor's
 * ordinary writer, when the request names the proposal and its digest
 * (`Assistant-Proposal`, `Assistant-Proposal-Digest`); the writer re-resolves the target and
 * records the disposition atomically. A proposal carries only allowlisted presentation fields:
 * never grants, budget, routes, tools, picker eligibility or a permission mode.
 *
 * A roleplay card preview decodes a PNG or JSON character card into bounded, displayed fields.
 * The agent-create writer imports exactly the previewed name and rules when the request names the
 * preview and its content digest (`Roleplay-Card-Preview`, `Roleplay-Card-Digest`).
 */
const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** The registered destination editors. */
export const AssistantProposalTargetType = z.enum(['assistantSettings', 'pickerDefaults']);
/** Fields a proposal may change, per editor. */
export const ASSISTANT_PROPOSAL_FIELDS = {
  assistantSettings: ['avatar', 'emoji', 'suggestions'],
  pickerDefaults: ['model', 'reasoning'],
} as const;

export const AssistantProposalTarget = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('assistantSettings'), agentId: Uuid }).strict(),
    z
      .object({
        type: z.literal('pickerDefaults'),
        agentId: Uuid,
        /** null: the company as a whole; otherwise one of its projects. */
        projectId: Uuid.nullable(),
      })
      .strict(),
  ])
  .meta({ id: 'AssistantProposalTarget' });

const SettingsChanges = z
  .object({
    avatar: AssistantAvatar.optional(),
    emoji: AssistantEmoji.nullable().optional(),
    suggestions: z.array(AssistantSuggestion).max(ASSISTANT_SUGGESTIONS_MAX).optional(),
  })
  .strict();
const DefaultsChanges = z
  .object({ model: ModelChoice.optional(), reasoning: ReasoningChoice.optional() })
  .strict();
const nonEmpty = (v: object) => Object.keys(v).length > 0;

export const AssistantProposalCreate = z
  .object({
    target: AssistantProposalTarget,
    /** The record's revision the proposer was shown (0 before its first save). */
    baseRevision: z.number().int().min(0),
    changes: z.union([SettingsChanges, DefaultsChanges]),
    /** The field the proposal was opened from; focus returns there. */
    originField: z.enum(['avatar', 'emoji', 'suggestions', 'model', 'reasoning']),
    /** The proposer's own cowork turn the proposal came from, if any. */
    originTurnId: Uuid.nullable().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const allowed: readonly string[] = ASSISTANT_PROPOSAL_FIELDS[v.target.type];
    const keys = Object.keys(v.changes);
    if (!nonEmpty(v.changes))
      ctx.addIssue({ code: 'custom', path: ['changes'], message: 'propose at least one change' });
    for (const k of keys)
      if (!allowed.includes(k))
        ctx.addIssue({ code: 'custom', path: ['changes', k], message: 'not proposable here' });
    if (!allowed.includes(v.originField))
      ctx.addIssue({
        code: 'custom',
        path: ['originField'],
        message: 'not a field of this editor',
      });
  })
  .meta({ id: 'AssistantProposalCreate' });

export const AssistantProposalReject = z
  .object({ reason: z.string().trim().min(1).max(500).nullable().optional() })
  .strict()
  .meta({ id: 'AssistantProposalReject' });

export const AssistantProposalRefresh = z
  .object({})
  .strict()
  .meta({ id: 'AssistantProposalRefresh' });

/** One reviewed field: the value when proposed and the proposed value. */
export const AssistantProposalChange = z
  .discriminatedUnion('field', [
    z
      .object({ field: z.literal('avatar'), before: AssistantAvatar, after: AssistantAvatar })
      .strict(),
    z
      .object({
        field: z.literal('emoji'),
        before: z.string().nullable(),
        after: z.string().nullable(),
      })
      .strict(),
    z
      .object({
        field: z.literal('suggestions'),
        before: z.array(z.string()),
        after: z.array(z.string()),
      })
      .strict(),
    z.object({ field: z.literal('model'), before: ModelChoice, after: ModelChoice }).strict(),
    z
      .object({ field: z.literal('reasoning'), before: ReasoningChoice, after: ReasoningChoice })
      .strict(),
  ])
  .meta({ id: 'AssistantProposalChange' });

export const AssistantProposalStatus = z.enum(['pending', 'applied', 'rejected', 'superseded']);

export const AssistantProposal = z
  .object({
    id: Uuid,
    companyId: Uuid,
    status: AssistantProposalStatus,
    /** Pending but past `expiresAt`: it can be refreshed or rejected, not applied. */
    expired: z.boolean(),
    proposer: z
      .object({ userId: Uuid, agentId: Uuid.nullable(), turnId: Uuid.nullable() })
      .strict(),
    target: z
      .object({
        type: AssistantProposalTargetType,
        agentId: Uuid,
        projectId: Uuid.nullable(),
        /** pickerDefaults: the only person who sees and applies it. */
        ownerUserId: Uuid.nullable(),
      })
      .strict(),
    /** `company`: everyone sees the result; `personal`: only the owner. */
    affectedScope: z.enum(['company', 'personal']),
    originField: z.string(),
    baseRevision: z.number().int().min(0),
    changes: z.array(AssistantProposalChange).min(1),
    /** The facts reviewed with the change; any difference needs a refresh. */
    dependencies: z.record(z.string(), z.unknown()),
    digest: Digest,
    expiresAt: Timestamp,
    createdAt: Timestamp,
    supersedesId: Uuid.nullable(),
    disposition: z
      .object({
        status: z.enum(['applied', 'rejected', 'superseded']),
        by: Uuid,
        at: Timestamp,
        /** The record's revision the application produced (the receipt). */
        appliedRevision: z.number().int().positive().nullable(),
        reason: z.string().nullable(),
        supersededBy: Uuid.nullable(),
      })
      .strict()
      .nullable(),
    /** Computed when read, against the record as it is now. */
    review: z
      .object({
        assistantName: z.string(),
        currentRevision: z.number().int().min(0),
        currentValues: z.record(z.string(), z.unknown()),
        stale: z.boolean(),
        staleReasons: z.array(z.string()),
        appliers: z.enum(['ownersAndAdmins', 'owner']),
        canApply: z.boolean(),
        canReject: z.boolean(),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'AssistantProposal' });

// ---------------------------------------------------------------- roleplay cards

/** Decoded upload bound (bytes). The request body itself is limited to 1 MiB. */
export const ROLEPLAY_CARD_MAX_BYTES = 512 * 1024;
export const ROLEPLAY_CARD_MAX_WORLD_ENTRIES = 100;

export const RoleplayCardPreviewCreate = z
  .object({
    encoding: z.enum(['png', 'json']),
    /** The file's bytes, standard base64. */
    contentBase64: z
      .string()
      .min(1)
      .max(Math.ceil(ROLEPLAY_CARD_MAX_BYTES / 3) * 4)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  })
  .strict()
  .meta({ id: 'RoleplayCardPreviewCreate' });

export const RoleplayCardUnsupportedReason = z.enum([
  'notImported',
  'executableExtension',
  'remoteReference',
  'credential',
  'unknownField',
]);

export const RoleplayCardWorldEntry = z
  .object({
    keys: z.array(z.string()).max(20),
    content: z.string().max(4000),
    /** Disabled (or empty) entries are shown and skipped. */
    enabled: z.boolean(),
  })
  .strict()
  .meta({ id: 'RoleplayCardWorldEntry' });

export const RoleplayCardPreview = z
  .object({
    id: Uuid,
    companyId: Uuid,
    sourceKind: z.enum(['png', 'json']),
    spec: z.enum(['chara_card_v1', 'chara_card_v2', 'chara_card_v3']),
    cardDigest: Digest,
    byteSize: z.number().int().min(1).max(ROLEPLAY_CARD_MAX_BYTES),
    /** The displayed fields; absent when the card leaves them empty. Strings are data. */
    card: z
      .object({
        name: z.string(),
        description: z.string().optional(),
        personality: z.string().optional(),
        scenario: z.string().optional(),
        systemPrompt: z.string().optional(),
        greeting: z.string().optional(),
        exampleMessages: z.string().optional(),
      })
      .strict(),
    worldEntries: z.array(RoleplayCardWorldEntry).max(ROLEPLAY_CARD_MAX_WORLD_ENTRIES),
    counts: z
      .object({
        worldEntries: z.number().int().min(0),
        importedWorldEntries: z.number().int().min(0),
        skippedWorldEntries: z.number().int().min(0),
        unsupported: z.number().int().min(0),
      })
      .strict(),
    /** Present fields that are not imported, by path and reason; values are never echoed. */
    unsupported: z
      .array(z.object({ path: z.string(), reason: RoleplayCardUnsupportedReason }).strict())
      .max(200),
    /** Exactly what an import writes as a new assistant's name and rules. */
    import: z
      .object({
        name: z.string(),
        instructions: z.string(),
        instructionsLength: z.number().int().min(0),
        contentDigest: Digest,
        importable: z.boolean(),
        reason: z.string().nullable(),
      })
      .strict(),
    status: z.enum(['previewed', 'imported']),
    importedAgentId: Uuid.nullable(),
    expiresAt: Timestamp,
    createdAt: Timestamp,
    createdBy: Uuid,
  })
  .strict()
  .meta({ id: 'RoleplayCardPreview' });

/** Request headers that bind a write to what was reviewed. */
export const ASSISTANT_PROPOSAL_HEADERS = {
  id: 'Assistant-Proposal',
  digest: 'Assistant-Proposal-Digest',
} as const;
export const ROLEPLAY_CARD_HEADERS = {
  id: 'Roleplay-Card-Preview',
  digest: 'Roleplay-Card-Digest',
} as const;

export type AssistantProposalCreate = z.infer<typeof AssistantProposalCreate>;
export type AssistantProposal = z.infer<typeof AssistantProposal>;
export type AssistantProposalChange = z.infer<typeof AssistantProposalChange>;
export type RoleplayCardPreview = z.infer<typeof RoleplayCardPreview>;
