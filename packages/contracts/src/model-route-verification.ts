import { z } from 'zod';
import { Timestamp, Uuid, Version } from './common.js';
import { ModelRoute } from './runtime.js';

/**
 * Cowork 07a: verify a configured model route (reuses ADR-0034 routing and ADR-0210 consent).
 * `POST /v1/companies/{companyId}/model-route-verifications` runs one bounded, non-generating
 * model-metadata read (the endpoint's model list; Ollama's tag list) for one AI employee's route,
 * from where that employee's model calls run, after checking the versions the caller reviewed.
 * Nothing is generated and nothing is charged. The result is recorded as a content-free receipt
 * (route, revisions, location, time, outcome) in the audit trail.
 *
 * `GET` returns the latest receipt per employee and route, each matched again to the current
 * route, endpoint and credential revisions and execution location: only a `current` receipt may
 * be shown as "last verified".
 */
export const ModelRouteVerificationRequest = z
  .object({
    agentId: Uuid,
    /** The employee version the caller reviewed; the route must be one of its routes. */
    agentVersion: Version,
    route: ModelRoute,
    /** The execution policy version the caller reviewed (0 = the defaults, nothing saved). */
    policyVersion: z.number().int().nonnegative(),
    /** The endpoint version reviewed, for an `openai-compatible:` route; null otherwise. */
    endpointVersion: Version.nullable().default(null),
  })
  .strict()
  .meta({ id: 'ModelRouteVerificationRequest' });
export type ModelRouteVerificationRequest = z.infer<typeof ModelRouteVerificationRequest>;

/** Where the employee's model calls run. Only `platform` has a probe today. */
export const ModelRouteLocation = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('platform') }).strict(),
    z.object({ kind: z.literal('workerPool'), workerPoolId: Uuid }).strict(),
  ])
  .meta({ id: 'ModelRouteLocation' });

/**
 * The price a run is charged per 1,000 tokens, in integer micro-dollars. `zero` is a configured
 * (or local) zero price; `unknown` means no price applies that the API can name (no endpoint).
 */
export const ModelRoutePrice = z
  .discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('configured'),
        promptPer1kMicros: z.number().int().nonnegative(),
        completionPer1kMicros: z.number().int().nonnegative(),
      })
      .strict(),
    z.object({ kind: z.literal('zero'), local: z.boolean() }).strict(),
    z.object({ kind: z.literal('unknown') }).strict(),
  ])
  .meta({ id: 'ModelRoutePrice' });

/** Costs that finished model calls on this route recorded (company-wide), not a price. */
export const ModelRouteRecordedUse = z
  .object({
    calls: z.number().int().nonnegative(),
    succeeded: z.number().int().nonnegative(),
    costMicros: z.number().int().nonnegative(),
    lastCallAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'ModelRouteRecordedUse' });

const reason = z.string().min(1).max(500);
export const MODEL_ROUTE_POLICY_DENIALS = [
  'route_not_allowed',
  'loopback_disabled',
  'destination_not_allowed',
  'pool_paid_route',
] as const;

/**
 * What the check found. Each outcome is distinct: `observed` is only a completed metadata read
 * that listed the route's model; a timeout, a refused credential, a missing private probe, a
 * policy denial (no request sent) and an answer without the model each have their own status.
 */
export const ModelRouteOutcome = z
  .discriminatedUnion('status', [
    z
      .object({
        status: z.literal('observed'),
        /** The one operation performed: `listModels` (OpenAI-compatible) or `ollamaTags`. */
        operation: z.enum(['listModels', 'ollamaTags']),
        httpStatus: z.number().int(),
        modelListed: z.literal(true),
        modelsReported: z.number().int().nonnegative(),
        latencyMs: z.number().int().nonnegative(),
      })
      .strict(),
    z.object({ status: z.literal('unreachable'), reason }).strict(),
    z.object({ status: z.literal('authRequired'), reason }).strict(),
    z
      .object({
        status: z.literal('unsupported'),
        reason,
        httpStatus: z.number().int().nullable(),
      })
      .strict(),
    z
      .object({
        status: z.literal('policyDenied'),
        code: z.enum(MODEL_ROUTE_POLICY_DENIALS),
        reason,
      })
      .strict(),
    z.object({ status: z.literal('unavailable'), reason }).strict(),
  ])
  .meta({ id: 'ModelRouteOutcome' });
export type ModelRouteOutcome = z.infer<typeof ModelRouteOutcome>;
export const MODEL_ROUTE_OUTCOMES = [
  'observed',
  'unreachable',
  'authRequired',
  'unsupported',
  'policyDenied',
  'unavailable',
] as const;

export const ModelRouteVerificationResult = z
  .object({
    /** The receipt's audit event id; null only if the receipt could not be read back. */
    evidenceRef: Uuid.nullable(),
    companyId: Uuid,
    agentId: Uuid,
    route: ModelRoute,
    location: ModelRouteLocation,
    /** The revisions this check was made against. */
    checked: z
      .object({
        agentVersion: Version,
        policyVersion: z.number().int().nonnegative(),
        endpointId: Uuid.nullable(),
        endpointVersion: Version.nullable(),
        /** The reference only (vault:NAME or env:NAME); never the value. */
        credentialRef: z.string().nullable(),
        /** The vaulted secret's version; null for env: references and no credential. */
        credentialRevision: z.number().int().nullable(),
      })
      .strict(),
    checkedAt: Timestamp,
    /** Requests sent to the destination: 0 when the check stopped before any (policy, probe). */
    requestsSent: z.number().int().min(0).max(1),
    outcome: ModelRouteOutcome,
    price: ModelRoutePrice,
    recordedUse: ModelRouteRecordedUse,
    /**
     * On `GET`: whether the receipt still matches the employee's routes and location and the
     * endpoint and credential revisions. On `POST`: true.
     */
    current: z.boolean(),
    /** Why a receipt is no longer current; null when it is. */
    staleReason: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'ModelRouteVerificationResult' });
export type ModelRouteVerificationResult = z.infer<typeof ModelRouteVerificationResult>;

export const ModelRouteVerificationList = z
  .object({ items: z.array(ModelRouteVerificationResult) })
  .strict()
  .meta({ id: 'ModelRouteVerificationList' });
export type ModelRouteVerificationList = z.infer<typeof ModelRouteVerificationList>;
