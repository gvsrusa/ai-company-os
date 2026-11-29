import { z } from 'zod';
import { RUN_STATES } from '@aicos/domain';
import { Timestamp, Uuid } from './common.js';
import { FILE_START_REFUSALS, FileStartLastTest } from './file-start.js';

/**
 * ADR-0166: the task's attempts as sources for "Start from these files" (ADR-0161), newest
 * first, one bounded page at a time. Each row is resolved from the attempt's records the same
 * way a start re-resolves it; the dialog resolves the selected attempt again on demand
 * (`GET /v1/agent-runs/:runId/file-start`) and the start pins that answer.
 */
export const FILE_START_ATTEMPTS_PAGE_MAX = 10;

export const FileStartAttemptsQuery = z
  .object({
    /** Opaque continuation from a previous page's `next`. */
    cursor: z.string().min(1).max(200).optional(),
    limit: z.coerce.number().int().min(1).max(FILE_START_ATTEMPTS_PAGE_MAX).default(5),
  })
  .strict();

export const FileStartAttempt = z
  .object({
    runId: Uuid,
    agentId: Uuid,
    agentName: z.string(),
    state: z.enum(RUN_STATES),
    createdAt: Timestamp,
    endedAt: Timestamp.nullable(),
    /** The task's most recent run. */
    latest: z.boolean(),
    eligible: z.boolean(),
    refusal: z
      .object({ code: z.enum(FILE_START_REFUSALS), message: z.string() })
      .strict()
      .nullable(),
    terminalType: z.string().nullable(),
    baseSha: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .nullable(),
    /** Final changed paths (0 when the attempt's files could not be resolved). */
    fileCount: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
    lastTest: FileStartLastTest.nullable(),
  })
  .strict()
  .meta({ id: 'FileStartAttempt' });

/** `GET /v1/tasks/:taskId/file-start-attempts`: the task's runs as start sources, paged. */
export const FileStartAttempts = z
  .object({
    taskId: Uuid,
    items: z.array(FileStartAttempt),
    next: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'FileStartAttempts' });
