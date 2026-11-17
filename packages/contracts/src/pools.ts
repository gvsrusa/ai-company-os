import { z } from 'zod';
import { POOL_TOKEN_PATTERN } from '@aicos/domain';
import { Timestamp, Uuid } from './common.js';

/** Private outbound-only worker pools (RUN-012, ADR-0035). */
export const WorkerPoolCreate = z
  .object({ name: z.string().trim().min(1).max(100) })
  .strict()
  .meta({ id: 'WorkerPoolCreate' });
export const WorkerPool = z
  .object({
    id: Uuid,
    companyId: Uuid,
    name: z.string(),
    /** The Temporal task queue the pool's private worker polls (`pool-<uuid>`). */
    taskQueue: z.string(),
    status: z.enum(['active', 'revoked']),
    /** Seen by a heartbeat within the last 120 seconds. */
    online: z.boolean(),
    lastSeenAt: Timestamp.nullable(),
    /** Version string the private worker reported in its last heartbeat. */
    lastVersion: z.string().nullable(),
    createdAt: Timestamp,
    revokedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'WorkerPool' });
/**
 * The pool token is returned once and stored only as its SHA-256 digest; an idempotent replay
 * of the create answers with `token: null`.
 */
export const WorkerPoolIssued = WorkerPool.extend({ token: z.string().nullable() })
  .strict()
  .meta({ id: 'WorkerPoolIssued' });
export const WorkerPoolList = z
  .object({ items: z.array(WorkerPool) })
  .strict()
  .meta({ id: 'WorkerPoolList' });
/** Sent by a private worker with `Authorization: Bearer <pool token>`. */
export const WorkerPoolHeartbeat = z
  .object({
    version: z
      .string()
      .regex(/^[A-Za-z0-9._@/+-]{1,100}$/, 'letters, digits and . _ @ / + - (1-100)'),
  })
  .strict()
  .meta({ id: 'WorkerPoolHeartbeat' });
export const WorkerPoolHeartbeatResult = z
  .object({
    poolId: Uuid,
    /** The organization the pool serves; a private worker refuses work for any other. */
    tenantId: Uuid,
    taskQueue: z.string(),
    offlineAfterSeconds: z.number().int(),
  })
  .strict()
  .meta({ id: 'WorkerPoolHeartbeatResult' });
export const PoolToken = z.string().regex(POOL_TOKEN_PATTERN);
