import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { TestReport, TestRunner } from './test-profiles.js';

/**
 * Baseline checks (ADR-0118): the repository's test profile run against an unmodified commit,
 * on the selected AI employee's execution environment, before any coding run. A check is not a
 * run: no model call, pull request, task transition or evidence comes from it.
 */

/** `POST /v1/tasks/:taskId/baseline-checks` with `If-Match` = the profile version shown. */
export const BaselineCheckRequest = z
  .object({ agentId: Uuid })
  .strict()
  .meta({ id: 'BaselineCheckRequest' });

/** The profile a check ran (or would run): a runner name, never a command line. */
export const BaselineCheckProfile = z
  .object({
    runner: TestRunner,
    version: z.number().int().min(0),
    timeoutSeconds: z.number().int().min(1),
    command: z.string(),
    image: z.string(),
  })
  .strict()
  .meta({ id: 'BaselineCheckProfile' });

export const BaselineCheckStatus = z
  .enum(['queued', 'running', 'completed', 'failed'])
  .meta({ id: 'BaselineCheckStatus' });

export const BaselineCheck = z
  .object({
    id: Uuid,
    taskId: Uuid,
    agentId: Uuid,
    repositoryId: Uuid,
    /** `owner/name` as recorded when the check was requested. */
    repositoryName: z.string(),
    defaultBranch: z.string(),
    commitSha: z.string().regex(/^[0-9a-f]{40}$/),
    profile: BaselineCheckProfile,
    execution: z.enum(['platform', 'pool']),
    workerPoolId: Uuid.nullable(),
    status: BaselineCheckStatus,
    /** The report computed from the sandbox output (completed checks only). */
    report: TestReport.nullable(),
    logSha256: z.string().nullable(),
    /** The log as stored (full on the check itself, its last 16 KB in a selection). */
    log: z.string().nullable(),
    logTruncated: z.boolean(),
    /** Why the check did not complete (failed checks only); plain text. */
    failureReason: z.string().nullable(),
    requestedBy: Uuid,
    createdAt: Timestamp,
    deadlineAt: Timestamp,
    startedAt: Timestamp.nullable(),
    finishedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'BaselineCheck' });

/** Why the latest check no longer describes the selection. */
export const BaselineCheckStaleReason = z
  .enum(['profile_changed', 'runner_image_changed', 'head_moved'])
  .meta({ id: 'BaselineCheckStaleReason' });

export const BaselineCheckFreshness = z
  .enum(['current', 'stale', 'unverified'])
  .meta({ id: 'BaselineCheckFreshness' });

/**
 * `GET /v1/tasks/:taskId/baseline-check?agentId=`: what a check of this selection would run, and
 * the latest check of the same repository on the same execution environment. A check of another
 * repository or environment never appears here.
 */
export const BaselineCheckSelection = z
  .object({
    taskId: Uuid,
    agentId: Uuid,
    repositoryId: Uuid,
    repositoryName: z.string(),
    execution: z.enum(['platform', 'pool']),
    workerPoolId: Uuid.nullable(),
    workerPoolName: z.string().nullable(),
    profile: BaselineCheckProfile,
    /** The default branch head the provider reports now; null when it could not be read. */
    headSha: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .nullable(),
    /** Why a check cannot be requested now (plain text), or null. */
    unavailable: z.string().nullable(),
    latest: BaselineCheck.nullable(),
    /**
     * ADR-0123: the latest check is still queued or running and its deadline passed by the
     * database's clock: its worker was lost. A person who may request checks can recover it.
     */
    overdue: z.boolean(),
    /**
     * ADR-0123: what the latest completed check says about the selection now, apart from its
     * outcome (a failing suite can be current). `current`: the provider's head was read and is the
     * tested commit, and the profile and runner image match. `stale`: a known difference (see
     * `stale`). `unverified`: profile and image match, but the head could not be read. Null when
     * the latest check did not complete.
     */
    freshness: BaselineCheckFreshness.nullable(),
    /** The latest check completed and is `freshness: current`. */
    current: z.boolean(),
    stale: z.array(BaselineCheckStaleReason),
    /** The caller may request a check (run.start). */
    canRequest: z.boolean(),
  })
  .strict()
  .meta({ id: 'BaselineCheckSelection' });

/**
 * ADR-0123: `POST /v1/tasks/:taskId/baseline-checks/:checkId/recover` (If-Match: the profile
 * version shown). Fails exactly that open check once its deadline passed, then queues a
 * replacement for the selection, in one transaction.
 */
export const BaselineCheckRecover = z
  .object({ agentId: Uuid })
  .strict()
  .meta({ id: 'BaselineCheckRecover' });
export const BaselineCheckRecovery = z
  .object({
    /** The lost check, now failed with the deadline reason. */
    expired: BaselineCheck,
    /** The check queued in its place (failed at once when the worker service is unreachable). */
    replacement: BaselineCheck,
  })
  .strict()
  .meta({ id: 'BaselineCheckRecovery' });
