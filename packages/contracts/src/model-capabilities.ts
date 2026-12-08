import { z } from 'zod';
import { Timestamp, Uuid, Version } from './common.js';
import { ModelRoute } from './runtime.js';
import { ModelRouteLocation, ModelRoutePrice } from './model-route-verification.js';
/** The reasoning values 05b's picker offers (ADR-0222); a route declares a subset. */
import { ReasoningLevel } from './assistant-defaults.js';

/**
 * Cowork 08 (ADR-0225): model routes qualified by named model and capability.
 *
 * A route (`provider:model`) is one named model. Its family adapter (protocol and adapter
 * version) is fixed by the build; an owner or admin may *declare* what the model accepts (input
 * modalities, reasoning values, a context limit) as an immutable revision. A declaration claims
 * nothing by itself. Each operation (`chat`, `toolCall`, `imageInput`) is *qualified* only by a
 * real call of that operation from the platform worker's location, recorded as an immutable
 * observation keyed to the endpoint revision, adapter version, credential revision and
 * declaration revision. When any key drifts, the observation stops qualifying the route and is
 * kept as evidence. A model listing (07a's `observed` metadata check), a scripted answer or a
 * sibling model's success qualifies nothing here.
 *
 * Money is integer microdollars. The configured price, the reserved maximum of a qualification
 * call and its settled charge are separate fields; an unknown price, unreported usage or an
 * unknown context size each have their own state.
 */
export const MODEL_OPERATIONS = ['chat', 'toolCall', 'imageInput'] as const;
export const ModelOperation = z.enum(MODEL_OPERATIONS).meta({ id: 'ModelOperation' });
export type ModelOperation = z.infer<typeof ModelOperation>;
export const MODEL_MODALITIES = ['text', 'image', 'audio'] as const;
export const ModelModality = z.enum(MODEL_MODALITIES);

const unique = <T>(a: T[]) => new Set(a).size === a.length;

/** `POST /v1/companies/{companyId}/model-capabilities` (owner/admin): a new declaration revision. */
export const ModelCapabilityDeclarationInput = z
  .object({
    route: ModelRoute,
    /** The revision the person reviewed; 0 when the route has no declaration yet. */
    expectedRevision: z.number().int().nonnegative(),
    inputModalities: z
      .array(ModelModality)
      .min(1)
      .max(3)
      .refine(unique, 'values must be unique')
      .refine((m) => m.includes('text'), 'must include text'),
    /** null: not declared (unknown). []: the model offers no reasoning control. */
    reasoningLevels: z.array(ReasoningLevel).max(3).refine(unique).nullable().default(null),
    contextLimitTokens: z.number().int().min(1).max(10_000_000).nullable().default(null),
  })
  .strict()
  .meta({ id: 'ModelCapabilityDeclarationInput' });
export type ModelCapabilityDeclarationInput = z.input<typeof ModelCapabilityDeclarationInput>;

export const ModelContextLimit = z
  .discriminatedUnion('state', [
    z.object({ state: z.literal('unknown') }).strict(),
    /** Declared by a person; never presented as observed. */
    z.object({ state: z.literal('declared'), tokens: z.number().int().positive() }).strict(),
  ])
  .meta({ id: 'ModelContextLimit' });

export const ModelCapabilityDeclaration = z
  .object({
    route: ModelRoute,
    revision: Version,
    inputModalities: z.array(ModelModality),
    reasoningLevels: z.array(ReasoningLevel).nullable(),
    contextLimit: ModelContextLimit,
    declaredBy: Uuid,
    declaredAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ModelCapabilityDeclaration' });
export type ModelCapabilityDeclaration = z.infer<typeof ModelCapabilityDeclaration>;

/**
 * `POST /v1/companies/{companyId}/model-qualifications` (owner/admin): qualify one operation of one
 * route. Every reviewed revision is checked again (412 when changed; nothing is sent). The person
 * confirms the maximum charge the page showed; a different maximum is refused with 412.
 */
export const ModelQualificationRequest = z
  .object({
    route: ModelRoute,
    operation: ModelOperation,
    /** A reasoning value to observe; null for none. */
    reasoning: ReasoningLevel.nullable().default(null),
    location: ModelRouteLocation,
    declarationRevision: Version.nullable(),
    endpointVersion: Version.nullable(),
    policyVersion: z.number().int().nonnegative(),
    /** The maximum charge shown before the call, in integer microdollars (0 for a free route). */
    maxChargeMicros: z.number().int().nonnegative(),
  })
  .strict()
  .meta({ id: 'ModelQualificationRequest' });
export type ModelQualificationRequest = z.input<typeof ModelQualificationRequest>;

export const MODEL_QUALIFICATION_STATUSES = [
  'qualified',
  'failed',
  'unreachable',
  'authRequired',
  'unsupported',
  'policyDenied',
  'unavailable',
] as const;
export const ModelQualificationStatus = z.enum(MODEL_QUALIFICATION_STATUSES);
export type ModelQualificationStatus = z.infer<typeof ModelQualificationStatus>;

/** `none` nothing chargeable left the platform; `free` a zero-priced or local route; `settled`
 * charged from reported usage within the reserved maximum; `ambiguous` the charge is unknown and
 * needs reconciliation (no usage, abandoned at the deadline, or usage beyond the bound). */
export const ModelSettlement = z.enum(['none', 'free', 'settled', 'ambiguous']);

export const ModelQualification = z
  .object({
    id: Uuid,
    companyId: Uuid,
    route: ModelRoute,
    operation: ModelOperation,
    reasoning: ReasoningLevel.nullable(),
    location: ModelRouteLocation,
    checked: z
      .object({
        declarationRevision: Version.nullable(),
        endpointId: Uuid.nullable(),
        endpointVersion: Version.nullable(),
        adapterProtocol: z.string().nullable(),
        adapterVersion: z.string().nullable(),
        /** The reference only (vault:NAME or env:NAME); never the value. */
        credentialRef: z.string().nullable(),
        credentialRevision: z.number().int().nullable(),
        policyVersion: z.number().int().nonnegative(),
      })
      .strict(),
    /** scheme://host[:port] the request went to (or would have); never a path or credential. */
    destination: z.string().nullable(),
    outcome: z
      .object({
        status: ModelQualificationStatus,
        /** A stable code for every non-qualified status (e.g. route_not_allowed, no_tool_call). */
        code: z.string().nullable(),
        reason: z.string().min(1).max(500),
      })
      .strict(),
    requestsSent: z.number().int().min(0).max(1),
    /** Whether the request asked the provider to retain it (acknowledged endpoints only). */
    storeRequested: z.boolean(),
    httpStatus: z.number().int().nullable(),
    latencyMs: z.number().int().nonnegative().nullable(),
    cost: z
      .object({
        unit: z.literal('microdollars'),
        /** The configured per-1k-token price at the time; null for a route without one. */
        configuredPer1k: z
          .object({
            promptMicros: z.number().int().nonnegative(),
            completionMicros: z.number().int().nonnegative(),
          })
          .strict()
          .nullable(),
        reservedMaxMicros: z.number().int().nonnegative(),
        settlement: ModelSettlement,
        /** Null unless settled or free. */
        settledMicros: z.number().int().nonnegative().nullable(),
      })
      .strict(),
    /** Token counts the provider reported; null when it reported none. */
    usage: z
      .object({
        promptTokens: z.number().int().nonnegative(),
        completionTokens: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
    toolCallObserved: z.boolean().nullable(),
    /** The request id of the qualification; its audit receipt carries the same correlation. */
    evidenceRef: Uuid,
    observedBy: Uuid,
    observedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ModelQualification' });
export type ModelQualification = z.infer<typeof ModelQualification>;

/** The POST answer: the recorded observation, current by construction. */
export const ModelQualificationResult = ModelQualification.extend({
  current: z.literal(true),
  staleReason: z.null(),
})
  .strict()
  .meta({ id: 'ModelQualificationResult' });
export type ModelQualificationResult = z.infer<typeof ModelQualificationResult>;

export const ModelCapabilityOperation = z
  .object({
    operation: ModelOperation,
    modality: ModelModality,
    /** Whether this build's adapter can send the operation at all. */
    sendable: z.boolean(),
    /** What a qualification call of this operation would do, shown before it is made. */
    quote: z
      .object({
        destination: z.string().nullable(),
        location: ModelRouteLocation,
        /** Null when no price applies that the API can name (no endpoint, or not sendable). */
        maxChargeMicros: z.number().int().nonnegative().nullable(),
        requestsAtMost: z.literal(1),
        outputTokenBound: z.number().int().positive(),
      })
      .strict(),
    latest: ModelQualification.nullable(),
    /** Whether the latest observation still matches every key now. */
    current: z.boolean(),
    staleReason: z.string().nullable(),
    qualified: z.boolean(),
    eligible: z.boolean(),
    eligibilityReason: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'ModelCapabilityOperation' });
export type ModelCapabilityOperation = z.infer<typeof ModelCapabilityOperation>;

export const ModelCapabilityPrice = z.union([
  ModelRoutePrice,
  z
    .object({
      kind: z.literal('configured'),
      unit: z.literal('microdollarsPer1kTokens'),
      promptPer1kMicros: z.number().int().nonnegative(),
      completionPer1kMicros: z.number().int().nonnegative(),
    })
    .strict(),
]);

export const ModelCapability = z
  .object({
    route: ModelRoute,
    model: z.string(),
    family: z
      .object({
        provider: z.string(),
        protocol: z.string(),
        adapterVersion: z.string(),
        location: z.enum(['privateLocal', 'configuredEndpoint']),
      })
      .strict()
      .nullable(),
    endpoint: z
      .object({
        id: Uuid,
        alias: z.string(),
        version: Version,
        destination: z.string().nullable(),
        credentialRef: z.string().nullable(),
        credentialRevision: z.number().int().nullable(),
        retention: z.enum(['off', 'acknowledged']),
      })
      .strict()
      .nullable(),
    policy: z.object({ allowed: z.boolean(), policyVersion: z.number().int() }).strict(),
    price: ModelCapabilityPrice,
    declaration: ModelCapabilityDeclaration.nullable(),
    /** Four separate facts; none implies another. */
    facts: z
      .object({
        configured: z
          .object({
            state: z.enum(['configured', 'notConfigured', 'noAdapter']),
            reason: z.string().nullable(),
          })
          .strict(),
        reachable: z
          .object({
            state: z.enum(['reachable', 'unreachable', 'unknown']),
            checkedAt: Timestamp.nullable(),
          })
          .strict(),
        qualified: z.object({ operations: z.array(ModelOperation) }).strict(),
        eligible: z.object({ operations: z.array(ModelOperation) }).strict(),
      })
      .strict(),
    operations: z.array(ModelCapabilityOperation),
    /** The ten latest observations of the route, newest first (kept as evidence after drift). */
    history: z.array(ModelQualification),
  })
  .strict()
  .meta({ id: 'ModelCapability' });
export type ModelCapability = z.infer<typeof ModelCapability>;

export const ModelCapabilityList = z
  .object({
    companyId: Uuid,
    policyVersion: z.number().int().nonnegative(),
    items: z.array(ModelCapability),
    /** Families without an adapter in this build, each tracked as its own entry. */
    trackedFamilies: z.array(
      z
        .object({
          family: z.string(),
          label: z.string(),
          state: z.literal('notYetQualified'),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'ModelCapabilityList' });
export type ModelCapabilityList = z.infer<typeof ModelCapabilityList>;

/** The display state of one operation: only a current, real observation is "qualified". */
export function operationState(
  op: ModelCapabilityOperation,
): 'eligible' | 'qualified' | 'stale' | 'notYetQualified' {
  if (op.eligible) return 'eligible';
  if (op.qualified) return 'qualified';
  if (op.latest && !op.current && op.latest.outcome.status === 'qualified') return 'stale';
  return 'notYetQualified';
}
