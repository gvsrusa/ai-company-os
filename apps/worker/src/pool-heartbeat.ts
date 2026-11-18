import { z } from 'zod';

/** The heartbeat answer (mirrors WorkerPoolHeartbeatResult in @aicos/contracts). */
export const WorkerPoolHeartbeatResult = z
  .object({
    poolId: z.uuid(),
    tenantId: z.uuid(),
    taskQueue: z.string().regex(/^pool-[0-9a-f-]{36}$/),
    offlineAfterSeconds: z.number().int(),
  })
  .strict();
