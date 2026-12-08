import { z } from 'zod';
import { DisplayName, Slug, Timestamp, Uuid } from './common.js';
import { Agent, AgentStatus, ModelRoute } from './runtime.js';

/**
 * Cowork 05b — manage an installed assistant and its picker defaults (ADR-0222). An installed
 * assistant is an employee; its status is the authority for active/paused eligibility. Shared
 * presentation (avatar or emoji, suggestions, order) is company data under `agent.manage`.
 * Remembered model / permission / reasoning choices belong to one person and one destination and
 * are always returned resolved against what is true now.
 */
const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);

export const ASSISTANT_SUGGESTIONS_MAX = 6;
export const ASSISTANT_SUGGESTION_MAX = 500;

/** The approved avatar set: no uploaded or external image. */
export const AssistantAvatar = z.enum(['initials', 'chip', 'spark', 'eye']);
/** One emoji: 1–8 non-ASCII, non-space code points (a pictograph with modifiers or joiners). */
export const AssistantEmoji = z
  .string()
  .regex(/^[^\p{ASCII}\s]{1,8}$/u, 'One emoji (no letters, digits or spaces)')
  .refine((s) => new TextEncoder().encode(s).length <= 32, 'One emoji, at most 32 bytes');
/** A prompt suggestion: text only, opened as an editable draft; it runs nothing. */
export const AssistantSuggestion = z
  .string()
  .min(1)
  .max(ASSISTANT_SUGGESTION_MAX)
  .refine((s) => s.trim() === s, 'No leading or trailing whitespace');

export const AssistantTemplateRef = z
  .object({ versionId: Uuid, roleKey: z.string() })
  .strict()
  .meta({ id: 'AssistantTemplateRef' });

/** Where a duplicate came from: the installed source and the exact revision copied. */
export const AssistantLineage = z
  .object({
    sourceAgentId: Uuid,
    sourceName: z.string(),
    sourceAgentVersion: z.number().int().positive(),
    sourceSettingsRevision: z.number().int().min(0),
    sourceInstructionsDigest: Digest,
    sourceTemplate: AssistantTemplateRef.nullable(),
    duplicatedBy: Uuid,
    duplicatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'AssistantLineage' });

export const AssistantSettings = z
  .object({
    agentId: Uuid,
    companyId: Uuid,
    slug: Slug,
    name: z.string(),
    roleTitle: z.string(),
    status: AgentStatus,
    /** The employee's version (changes with status and any employee edit). */
    agentVersion: z.number().int().positive(),
    modelRoutes: z.array(z.string()),
    /** Settings revision; 0 before the first save. Sent back as If-Match. */
    revision: z.number().int().min(0),
    avatar: AssistantAvatar,
    emoji: z.string().nullable(),
    suggestions: z.array(z.string()).max(ASSISTANT_SUGGESTIONS_MAX),
    /** Position in pickers (0 first); null for a retired employee. */
    position: z.number().int().min(0).nullable(),
    /** The template revision this employee was hired from, if any. */
    template: AssistantTemplateRef.nullable(),
    lineage: AssistantLineage.nullable(),
  })
  .strict()
  .meta({ id: 'AssistantSettings' });

export const AssistantSettingsList = z
  .object({
    companyId: Uuid,
    /** The company's order revision; 0 before any order was saved. */
    orderRevision: z.number().int().min(0),
    items: z.array(AssistantSettings),
  })
  .strict()
  .meta({ id: 'AssistantSettingsList' });

export const AssistantSettingsUpdate = z
  .object({
    avatar: AssistantAvatar.optional(),
    emoji: AssistantEmoji.nullable().optional(),
    suggestions: z.array(AssistantSuggestion).max(ASSISTANT_SUGGESTIONS_MAX).optional(),
    /** Shown in pickers (active) or hidden from new selections (paused). */
    enabled: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'at least one field is required' })
  .meta({ id: 'AssistantSettingsUpdate' });

export const AssistantOrderUpdate = z
  .object({
    revision: z.number().int().min(0),
    agentIds: z
      .array(Uuid)
      .min(1)
      .max(500)
      .refine((ids) => new Set(ids.map((i) => i.toLowerCase())).size === ids.length, {
        message: 'each employee appears once',
      }),
  })
  .strict()
  .meta({ id: 'AssistantOrderUpdate' });

/** Duplicate one installed employee: the reviewed source revision, a fresh slug and a name. */
export const AssistantDuplicate = z
  .object({
    sourceRevision: z.number().int().positive(),
    sourceSettingsRevision: z.number().int().min(0),
    slug: Slug,
    name: DisplayName,
  })
  .strict()
  .meta({ id: 'AssistantDuplicate' });

export const AssistantDuplicateReceipt = z
  .object({ agent: Agent, settings: AssistantSettings, orderRevision: z.number().int().positive() })
  .strict()
  .meta({ id: 'AssistantDuplicateReceipt' });

export const PermissionMode = z.enum(['ask', 'autoReadOnly']);
export const ReasoningLevel = z.enum(['low', 'medium', 'high']);
const choice = <T extends z.ZodType>(value: T) =>
  z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('fixed'), value }).strict(),
    z.object({ mode: z.literal('lastUsed') }).strict(),
  ]);
export const ModelChoice = choice(ModelRoute).meta({ id: 'ModelChoice' });
export const PermissionChoice = choice(PermissionMode).meta({ id: 'PermissionChoice' });
export const ReasoningChoice = choice(ReasoningLevel).meta({ id: 'ReasoningChoice' });

/** One person's remembered choices for one employee in one destination. */
export const PickerDefaults = z
  .object({
    /** 0: nothing saved; the safe defaults apply. */
    revision: z.number().int().min(0),
    model: ModelChoice,
    permission: PermissionChoice,
    reasoning: ReasoningChoice,
    /** Recorded only after an authorized use succeeded. */
    lastUsed: z
      .object({
        model: z.string().nullable(),
        permission: PermissionMode.nullable(),
        reasoning: ReasoningLevel.nullable(),
        at: Timestamp.nullable(),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'PickerDefaults' });

export const PickerDefaultsQuery = z
  .object({ agentId: Uuid, projectId: Uuid.optional() })
  .strict()
  .meta({ id: 'PickerDefaultsQuery' });

export const PickerDefaultsUpdate = z
  .object({
    agentId: Uuid,
    /** null: the company as a whole; otherwise one of its projects. */
    projectId: Uuid.nullable(),
    revision: z.number().int().min(0),
    model: ModelChoice,
    permission: PermissionChoice,
    reasoning: ReasoningChoice,
  })
  .strict()
  .meta({ id: 'PickerDefaultsUpdate' });

/** The effective choice, or a field-specific reason it needs review before dispatch. */
export const ResolvedChoice = z
  .discriminatedUnion('state', [
    z
      .object({
        state: z.literal('ready'),
        value: z.string(),
        source: z.enum(['fixed', 'lastUsed', 'employee', 'default']),
      })
      .strict(),
    z
      .object({
        state: z.literal('needsReview'),
        reason: z.enum(['routeRemoved', 'routeNotAllowed', 'noAllowedRoute', 'valueUnavailable']),
        detail: z.string(),
      })
      .strict(),
    z
      .object({
        state: z.literal('unavailable'),
        reason: z.literal('capabilityUnknown'),
        detail: z.string(),
      })
      .strict(),
  ])
  .meta({ id: 'ResolvedChoice' });

export const PickerResolution = z
  .object({
    eligible: z.boolean(),
    /** Why the employee cannot be picked for new work (paused or retired), else null. */
    reason: z.string().nullable(),
    model: ResolvedChoice,
    permission: ResolvedChoice,
    reasoning: ResolvedChoice,
  })
  .strict()
  .meta({ id: 'PickerResolution' });

export const ResolvedPickerDefaults = PickerDefaults.extend({
  companyId: Uuid,
  agentId: Uuid,
  projectId: Uuid.nullable(),
  policyVersion: z.number().int().min(0),
  employee: z.object({ name: z.string(), status: AgentStatus }).strict(),
  resolved: PickerResolution,
})
  .strict()
  .meta({ id: 'ResolvedPickerDefaults' });

export type PickerDefaultsT = z.infer<typeof PickerDefaults>;
export type PickerResolutionT = z.infer<typeof PickerResolution>;
type Resolved = z.infer<typeof ResolvedChoice>;

/** What is true now, read by the caller for the person, destination and employee. */
export interface PickerFacts {
  name: string;
  status: z.infer<typeof AgentStatus>;
  /** The employee's routes, in its order. */
  routes: readonly string[];
  /** Routes the company's current execution policy allows. */
  allowed: readonly string[];
  policyVersion: number;
  /** Declared by the route; null while unknown (before slice 08), so nothing is sent. */
  permissionModes: readonly string[] | null;
  reasoningLevels: readonly string[] | null;
}

/**
 * Resolve remembered defaults against current facts (ADR-0222 §5–6). Identical to the API's
 * resolver; the composer calls it again at submission so a remembered choice outside current
 * authority produces a reviewable reason before dispatch.
 */
export function resolvePickerDefaults(
  f: PickerFacts,
  d: Pick<PickerDefaultsT, 'model' | 'permission' | 'reasoning' | 'lastUsed'>,
): PickerResolutionT {
  const policy =
    f.policyVersion === 0
      ? 'the default execution policy'
      : `execution policy version ${f.policyVersion}`;
  const eligible = f.routes.filter((r) => f.allowed.includes(r));
  const checkRoute = (route: string, source: 'fixed' | 'lastUsed', what: string): Resolved =>
    !f.routes.includes(route)
      ? {
          state: 'needsReview',
          reason: 'routeRemoved',
          detail: `The ${what} model ${route} is no longer one of ${f.name}'s routes. Choose a model again.`,
        }
      : !f.allowed.includes(route)
        ? {
            state: 'needsReview',
            reason: 'routeNotAllowed',
            detail: `The ${what} model ${route} is not allowed by ${policy}. Choose an allowed model.`,
          }
        : { state: 'ready', value: route, source };
  const model: Resolved =
    d.model.mode === 'fixed'
      ? checkRoute(d.model.value, 'fixed', 'chosen')
      : d.lastUsed.model
        ? checkRoute(d.lastUsed.model, 'lastUsed', 'last used')
        : eligible[0]
          ? { state: 'ready', value: eligible[0], source: 'employee' }
          : {
              state: 'needsReview',
              reason: 'noAllowedRoute',
              detail: `None of ${f.name}'s model routes is allowed by ${policy}, so it cannot be used here.`,
            };
  const capability = (
    key: 'permission' | 'reasoning',
    known: readonly string[] | null,
    label: string,
    fallback: string | null,
  ): Resolved => {
    if (!known)
      return {
        state: 'unavailable',
        reason: 'capabilityUnknown',
        detail: `This route declares no ${label} control yet, so none is sent.`,
      };
    const c = d[key];
    const last = d.lastUsed[key];
    const [value, source]: [string | null, 'fixed' | 'lastUsed' | 'default'] =
      c.mode === 'fixed'
        ? [c.value, 'fixed']
        : last
          ? [last, 'lastUsed']
          : [fallback ?? known[0] ?? null, 'default'];
    if (value === null)
      return {
        state: 'unavailable',
        reason: 'capabilityUnknown',
        detail: `This route offers no ${label} choice.`,
      };
    return known.includes(value)
      ? { state: 'ready', value, source }
      : {
          state: 'needsReview',
          reason: 'valueUnavailable',
          detail: `The remembered ${label} "${value}" is not offered by this route. Choose again.`,
        };
  };
  return {
    eligible: f.status === 'active',
    reason:
      f.status === 'active'
        ? null
        : f.status === 'paused'
          ? `${f.name} is paused, so it is not offered for new work. Enable it, or pick another employee.`
          : `${f.name} is retired and cannot take new work.`,
    model,
    permission: capability('permission', f.permissionModes, 'permission', 'ask'),
    reasoning: capability('reasoning', f.reasoningLevels, 'reasoning', null),
  };
}
