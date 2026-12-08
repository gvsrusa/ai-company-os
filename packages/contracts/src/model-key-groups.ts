import { z } from 'zod';
import { Timestamp, Uuid, Version } from './common.js';
import { ModelRoute } from './runtime.js';
import { ModelOperation } from './model-capabilities.js';

/**
 * Cowork 08b (ADR-0225 addendum): discover named models and rotate a bounded provider key group.
 *
 * A configured OpenAI-compatible endpoint may have one ordered key group: company vault
 * *references* (`vault:NAME`), never values. A change of references or order is a new group
 * revision. Endpoints without a group keep their single credential path unchanged.
 *
 * A batch is one reviewed logical operation against the exact group, endpoint and policy
 * revisions shown: `discover` (list the endpoint's models with one reference, never billable),
 * `testOne`, `testAll` (at most two probes in flight) or `rotate` (one bounded call trying
 * references in order). The destination, named model, storage terms and location never change
 * within a batch. A rotating call advances only past a definitive rejection known to precede
 * billable execution (refused credential, model not entitled, rate limit) or a send that
 * transmitted nothing; an ambiguous outcome stops it and keeps its reservation.
 *
 * Discovered, declared, qualified and eligible are four separate facts: a listing or a passing key
 * check qualifies nothing (qualification stays with Cowork 08's observations).
 *
 * Money is integer microdollars; the reserved maximum and the settled charge are separate.
 */
export const VAULT_REFERENCE = /^vault:[A-Z][A-Z0-9_]{2,63}$/;
export const VaultReference = z
  .string()
  .regex(
    VAULT_REFERENCE,
    'must be a company vault reference, vault:NAME (an environment reference or a value is not accepted)',
  );
export const MODEL_KEY_GROUP_MAX_MEMBERS = 8;
export const MODEL_KEY_MAX_CONCURRENCY = 2;
/** The most one reviewed batch may reserve in total: $1. */
export const MODEL_KEY_BATCH_MAX_MICROS = 1_000_000;

const ModelName = z
  .string()
  .regex(/^[A-Za-z0-9._:/-]{1,100}$/, 'must be a model name of 1-100 characters [A-Za-z0-9._:/-]');

export const ModelKeyGroupMemberInput = z
  .object({ credentialRef: VaultReference, enabled: z.boolean() })
  .strict();

/** `PUT /v1/companies/{companyId}/model-key-groups/{endpointId}` (owner/admin). */
export const ModelKeyGroupInput = z
  .object({
    /** The revision the person reviewed; 0 when the endpoint has no group yet. */
    expectedRevision: z.number().int().nonnegative(),
    /** Ordered: the first eligible reference is tried first. */
    members: z
      .array(ModelKeyGroupMemberInput)
      .min(1)
      .max(MODEL_KEY_GROUP_MAX_MEMBERS)
      .refine(
        (m) => new Set(m.map((x) => x.credentialRef)).size === m.length,
        'each reference may appear once',
      ),
  })
  .strict()
  .meta({ id: 'ModelKeyGroupInput' });
export type ModelKeyGroupInput = z.input<typeof ModelKeyGroupInput>;

export const ModelKeyGroup = z
  .object({
    id: Uuid,
    companyId: Uuid,
    endpointId: Uuid,
    revision: Version,
    members: z.array(
      z
        .object({
          position: z.number().int().min(1).max(MODEL_KEY_GROUP_MAX_MEMBERS),
          credentialRef: VaultReference,
          enabled: z.boolean(),
        })
        .strict(),
    ),
    updatedBy: Uuid,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ModelKeyGroup' });
export type ModelKeyGroup = z.infer<typeof ModelKeyGroup>;

export const MODEL_KEY_DISPOSITIONS = [
  'ok',
  'invalidCredential',
  'notEntitled',
  'rateLimited',
  'failed',
  'unreachable',
  'ambiguous',
  'unsupported',
  'skipped',
  'refused',
] as const;
export const ModelKeyDisposition = z.enum(MODEL_KEY_DISPOSITIONS);
export type ModelKeyDisposition = z.infer<typeof ModelKeyDisposition>;

/** `pending` none until a definitive answer; `none` nothing chargeable left; `free` zero-priced or
 * a listing; `settled` from reported usage within the reservation; `ambiguous` unknown charge. */
export const ModelKeySettlement = z.enum(['pending', 'none', 'free', 'settled', 'ambiguous']);

export const ModelKeyAttempt = z
  .object({
    id: Uuid,
    batchId: Uuid,
    groupId: Uuid,
    groupRevision: Version,
    sequence: z.number().int().min(1).max(MODEL_KEY_GROUP_MAX_MEMBERS),
    position: z.number().int().min(1).max(MODEL_KEY_GROUP_MAX_MEMBERS),
    /** The reference only; never the value. */
    credentialRef: VaultReference,
    /** The secret's version the attempt used; null when it did not resolve. */
    credentialRevision: z.number().int().positive().nullable(),
    endpointVersion: Version,
    operation: z.enum(['discover', 'chat']),
    route: ModelRoute.nullable(),
    /** scheme://host[:port] only. */
    destination: z.string(),
    state: z.enum(['claimed', 'finished']),
    /** For a claimed attempt: in flight, or its sender was lost (outcome unknown). */
    pending: z.enum(['inFlight', 'awaitingReconciliation']).nullable(),
    disposition: ModelKeyDisposition.nullable(),
    code: z.string().nullable(),
    reason: z.string().nullable(),
    /** Null while claimed (whether bytes left is not yet known). */
    requestsSent: z.number().int().min(0).max(1).nullable(),
    httpStatus: z.number().int().nullable(),
    latencyMs: z.number().int().nonnegative().nullable(),
    retryAfterUntil: Timestamp.nullable(),
    observedModels: z.array(z.string()).nullable(),
    cost: z
      .object({
        unit: z.literal('microdollars'),
        reservedMaxMicros: z.number().int().nonnegative(),
        settlement: ModelKeySettlement,
        settledMicros: z.number().int().nonnegative().nullable(),
      })
      .strict(),
    usage: z
      .object({
        promptTokens: z.number().int().nonnegative(),
        completionTokens: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
    evidenceRef: Uuid,
    claimedBy: Uuid,
    claimedAt: Timestamp,
    finishedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'ModelKeyAttempt' });
export type ModelKeyAttempt = z.infer<typeof ModelKeyAttempt>;

export const MODEL_KEY_BATCH_KINDS = ['discover', 'testOne', 'testAll', 'rotate'] as const;
export const ModelKeyBatchKind = z.enum(MODEL_KEY_BATCH_KINDS);

const BatchFields = {
  id: Uuid,
  companyId: Uuid,
  groupId: Uuid,
  groupRevision: Version,
  endpointId: Uuid,
  endpointVersion: Version,
  policyVersion: z.number().int().nonnegative(),
  kind: ModelKeyBatchKind,
  operation: z.enum(['discover', 'chat']),
  route: ModelRoute.nullable(),
  destination: z.string(),
  location: z.object({ kind: z.literal('platform') }).strict(),
  storeRequested: z.boolean(),
  maxConcurrency: z.number().int().min(1).max(MODEL_KEY_MAX_CONCURRENCY),
  approvedTotalMicros: z.number().int().nonnegative().max(MODEL_KEY_BATCH_MAX_MICROS),
  /** completed; exhausted (a rotation ran out of references); stopped (an outcome that is not a
   * definitive pre-billing rejection ended a rotation). Null until finished. */
  result: z.enum(['completed', 'exhausted', 'stopped']).nullable(),
  pending: z.enum(['inFlight', 'interrupted']).nullable(),
  evidenceRef: Uuid,
  createdBy: Uuid,
  createdAt: Timestamp,
  finishedAt: Timestamp.nullable(),
};

export const ModelKeyBatchSummary = z
  .object(BatchFields)
  .strict()
  .meta({ id: 'ModelKeyBatchSummary' });

export const ModelKeyBatch = z
  .object({
    ...BatchFields,
    /** The reference that answered a chat probe of this batch (the rotation's selection). */
    selected: z
      .object({
        position: z.number().int().min(1),
        credentialRef: VaultReference,
        credentialRevision: z.number().int().positive().nullable(),
        attemptId: Uuid,
      })
      .strict()
      .nullable(),
    attempts: z.array(ModelKeyAttempt),
  })
  .strict()
  .meta({ id: 'ModelKeyBatch' });
export type ModelKeyBatch = z.infer<typeof ModelKeyBatch>;

/**
 * `POST /v1/companies/{companyId}/model-key-groups/{endpointId}/batches` (owner/admin,
 * Idempotency-Key required). Every reviewed revision is checked again (412 sends nothing), and
 * the total maximum charge must equal the one shown.
 */
export const ModelKeyBatchRequest = z
  .object({
    kind: ModelKeyBatchKind,
    groupRevision: Version,
    endpointVersion: Version,
    policyVersion: z.number().int().nonnegative(),
    /** The named model a chat probe sends to; null for discovery. */
    model: ModelName.nullable(),
    /** The reference of testOne (required) or discovery (optional); null otherwise. */
    position: z.number().int().min(1).max(MODEL_KEY_GROUP_MAX_MEMBERS).nullable(),
    maxTotalChargeMicros: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((b, ctx) => {
    if ((b.kind === 'discover') !== (b.model === null))
      ctx.addIssue({
        code: 'custom',
        path: ['model'],
        message: 'discovery names no model; every other batch names one',
      });
    if (b.kind === 'testOne' && b.position === null)
      ctx.addIssue({ code: 'custom', path: ['position'], message: 'required for testOne' });
    if ((b.kind === 'testAll' || b.kind === 'rotate') && b.position !== null)
      ctx.addIssue({ code: 'custom', path: ['position'], message: 'must be null' });
  })
  .meta({ id: 'ModelKeyBatchRequest' });
export type ModelKeyBatchRequest = z.input<typeof ModelKeyBatchRequest>;

export const ModelKeyMember = z
  .object({
    position: z.number().int().min(1).max(MODEL_KEY_GROUP_MAX_MEMBERS),
    credentialRef: VaultReference,
    enabled: z.boolean(),
    reference: z
      .object({
        state: z.enum(['active', 'revoked', 'missing']),
        revision: z.number().int().positive().nullable(),
      })
      .strict(),
    selection: z
      .object({
        eligible: z.boolean(),
        excludedBy: z.enum(['disabled', 'rate_limit_backoff']).nullable(),
      })
      .strict(),
    health: z
      .object({
        latest: ModelKeyAttempt.nullable(),
        /** Whether the latest attempt still matches the endpoint and the secret's revision. */
        current: z.boolean(),
        staleReason: z.string().nullable(),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'ModelKeyMember' });
export type ModelKeyMember = z.infer<typeof ModelKeyMember>;

export const ModelKeyModel = z
  .object({
    model: z.string(),
    route: ModelRoute,
    discovered: z.boolean(),
    declared: z.boolean(),
    allowed: z.boolean(),
    qualifiedOperations: z.array(ModelOperation),
    eligibleOperations: z.array(ModelOperation),
    /** The most one chat probe to this model can be charged at the configured price. */
    chatProbeMaxMicros: z.number().int().nonnegative(),
  })
  .strict();
export type ModelKeyModel = z.infer<typeof ModelKeyModel>;

export const ModelKeyGroupItem = z
  .object({
    endpoint: z
      .object({
        id: Uuid,
        alias: z.string(),
        version: Version,
        /** Null when the platform worker would refuse the destination. */
        destination: z.string().nullable(),
        /** The single reference existing calls use when the endpoint has no group. */
        legacyCredentialRef: z.string().nullable(),
        storage: z.enum(['off', 'acknowledged', 'unacknowledged']),
      })
      .strict(),
    group: ModelKeyGroup.nullable(),
    members: z.array(ModelKeyMember),
    discovery: z
      .object({
        attempt: ModelKeyAttempt,
        current: z.boolean(),
        staleReason: z.string().nullable(),
      })
      .strict()
      .nullable(),
    models: z.array(ModelKeyModel),
    /** What a batch would do, shown before it is sent. */
    quote: z
      .object({
        destination: z.string().nullable(),
        location: z.object({ kind: z.literal('platform') }).strict(),
        storage: z.enum(['off', 'acknowledged', 'unacknowledged']),
        maxConcurrency: z.literal(MODEL_KEY_MAX_CONCURRENCY),
        outputTokenBound: z.number().int().positive(),
        maxTotalMicros: z.literal(MODEL_KEY_BATCH_MAX_MICROS),
      })
      .strict(),
    inFlight: z.boolean(),
    recentBatches: z.array(ModelKeyBatchSummary),
  })
  .strict()
  .meta({ id: 'ModelKeyGroupItem' });
export type ModelKeyGroupItem = z.infer<typeof ModelKeyGroupItem>;

export const ModelKeyGroupList = z
  .object({
    companyId: Uuid,
    policyVersion: z.number().int().nonnegative(),
    items: z.array(ModelKeyGroupItem),
  })
  .strict()
  .meta({ id: 'ModelKeyGroupList' });
export type ModelKeyGroupList = z.infer<typeof ModelKeyGroupList>;

/** References a batch of this kind may bill: testAll every eligible member; otherwise one. */
export function billableProbes(
  kind: z.infer<typeof ModelKeyBatchKind>,
  members: Pick<ModelKeyMember, 'selection'>[],
): number {
  if (kind === 'discover') return 0;
  if (kind === 'testAll') return members.filter((m) => m.selection.eligible).length;
  return 1;
}

/** The total maximum charge a batch reserves, as the API computes it. */
export function batchMaxMicros(
  kind: z.infer<typeof ModelKeyBatchKind>,
  members: Pick<ModelKeyMember, 'selection'>[],
  perProbeMicros: number,
): number {
  return billableProbes(kind, members) * perProbeMicros;
}
