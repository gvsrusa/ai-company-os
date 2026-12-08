import { z } from 'zod';
import { isAllowedEndpointUrl } from '@aicos/domain';
import { Timestamp, Uuid, Version } from './common.js';
import { SecretRef } from './engineering.js';

/** Company-scoped OpenAI-compatible endpoints (RUN-007, ADR-0034). */
export const EndpointAlias = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{1,39}$/, 'lowercase letters, digits and dashes (2-40)');
export const EndpointBaseUrl = z.string().max(500).refine(isAllowedEndpointUrl, {
  message: 'must be an https URL, or http on a loopback host (127.0.0.1, localhost, [::1])',
});
const Price = z.number().int().min(0).max(1_000_000_000);

/**
 * Explicit retention consent for stored completions (ADR-0088 addendum, 07a). Required when an
 * endpoint is created with storage, when storage is turned on, when the base URL changes while
 * storage stays on, and once for rows turned on before consent was recorded. Bound to the
 * company, the destination that will receive stored calls and the revision the person reviewed
 * (`null` when creating; the `If-Match` version when editing). The actor is the signed-in user.
 * Rejected when the write leaves storage off.
 */
export const StoreRetentionAcknowledgement = z
  .object({
    acknowledged: z.literal(true),
    companyId: Uuid,
    baseUrl: EndpointBaseUrl,
    reviewedVersion: Version.nullable(),
  })
  .strict()
  .meta({ id: 'StoreRetentionAcknowledgement' });

export const ModelEndpointCreate = z
  .object({
    alias: EndpointAlias,
    baseUrl: EndpointBaseUrl,
    /** Tenant-namespaced secret reference (ADR-0028); null for a keyless local server. */
    credentialRef: SecretRef.nullable().default(null),
    /** Integer micro-dollars per 1000 prompt tokens. */
    pricePer1kPromptMicros: Price,
    /** Integer micro-dollars per 1000 completion tokens. */
    pricePer1kCompletionMicros: Price,
    /**
     * Stored completion receipts (ADR-0088): send `store: true` with every call on this
     * endpoint so the provider retains the prompt and the completion, and an ambiguous hold can
     * later be settled from its usage record. The provider may keep that content under its own
     * retention terms. Default off; owners and admins only.
     */
    storeCompletions: z.boolean().default(false),
    retentionAcknowledgement: StoreRetentionAcknowledgement.optional(),
  })
  .strict()
  .meta({ id: 'ModelEndpointCreate' });
export const ModelEndpointUpdate = z
  .object({
    baseUrl: EndpointBaseUrl.optional(),
    credentialRef: SecretRef.nullable().optional(),
    pricePer1kPromptMicros: Price.optional(),
    pricePer1kCompletionMicros: Price.optional(),
    storeCompletions: z.boolean().optional(),
    retentionAcknowledgement: StoreRetentionAcknowledgement.optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'at least one field is required',
  })
  .meta({ id: 'ModelEndpointUpdate' });
export const ModelEndpoint = z
  .object({
    id: Uuid,
    companyId: Uuid,
    alias: z.string(),
    /** Use as `openai-compatible:<alias>:<model>`. */
    routePrefix: z.string(),
    baseUrl: z.string(),
    credentialRef: z.string().nullable(),
    pricePer1kPromptMicros: z.number().int(),
    pricePer1kCompletionMicros: z.number().int(),
    /** `store: true` is sent with every call (stored completion receipts, ADR-0088). */
    storeCompletions: z.boolean(),
    version: Version,
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ModelEndpoint' });
export const ModelEndpointList = z
  .object({ items: z.array(ModelEndpoint) })
  .strict()
  .meta({ id: 'ModelEndpointList' });
