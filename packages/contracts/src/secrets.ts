import { z } from 'zod';
import { TENANT_SECRET_MAX_BYTES, TENANT_SECRET_NAME } from '@aicos/domain';
import { Timestamp, Uuid, Version } from './common.js';

/**
 * Tenant secret store (INT-001, ADR-0047): write-only, company-scoped secrets that records
 * reference as `vault:<NAME>`. No response ever carries a value.
 */
export const TenantSecretName = z
  .string()
  .regex(TENANT_SECRET_NAME, 'must be 3-64 characters: A-Z, 0-9 and _, starting with a letter');

export const TenantSecretPut = z
  .object({
    /** The secret value: 1 byte to 16 KB of UTF-8 text. Never returned. */
    value: z
      .string()
      .min(1)
      .refine((v) => Buffer.byteLength(v, 'utf8') <= TENANT_SECRET_MAX_BYTES, {
        message: `must be at most ${TENANT_SECRET_MAX_BYTES} bytes`,
      }),
  })
  .strict()
  .meta({ id: 'TenantSecretPut' });

export const TenantSecret = z
  .object({
    companyId: Uuid,
    name: z.string(),
    /** What records store: `vault:<name>`. */
    reference: z.string(),
    status: z.enum(['active', 'revoked']),
    version: Version,
    createdAt: Timestamp,
    updatedAt: Timestamp,
    lastUsedAt: Timestamp.nullable(),
    revokedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'TenantSecret' });

export const TenantSecretList = z
  .object({
    items: z.array(TenantSecret),
    /** False when the operator has not set SECRET_STORE_MASTER_KEY_REF: writes are refused. */
    storeConfigured: z.boolean(),
  })
  .strict()
  .meta({ id: 'TenantSecretList' });
