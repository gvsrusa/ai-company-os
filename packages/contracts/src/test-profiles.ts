import { z } from 'zod';
import { TEST_OUTCOMES, TEST_RUNNERS, TEST_TIMEOUT_SECONDS } from '@aicos/domain';
import { Timestamp, Uuid } from './common.js';

/**
 * Repository test profiles and rework continuation (ADR-0074).
 */
export const TestRunner = z.enum(TEST_RUNNERS).meta({ id: 'TestRunner' });

/** One runner the platform offers: a fixed command in a pinned, offline sandbox image. */
export const TestRunnerOption = z
  .object({
    runner: TestRunner,
    label: z.string(),
    command: z.string(),
    image: z.string(),
    offline: z.string(),
  })
  .strict()
  .meta({ id: 'TestRunnerOption' });

/** A repository's test profile; `version` 0 (no row) is the platform default (`node_test`). */
export const RepositoryTestProfile = z
  .object({
    repositoryId: Uuid,
    runner: TestRunner,
    command: z.string(),
    image: z.string(),
    timeoutSeconds: z.number().int().min(TEST_TIMEOUT_SECONDS.min).max(TEST_TIMEOUT_SECONDS.max),
    version: z.number().int().min(0),
    updatedBy: Uuid.nullable(),
    updatedAt: Timestamp.nullable(),
    runners: z.array(TestRunnerOption),
  })
  .strict()
  .meta({ id: 'RepositoryTestProfile' });

export const RepositoryTestProfileUpdate = z
  .object({
    runner: TestRunner,
    timeoutSeconds: z
      .number()
      .int()
      .min(TEST_TIMEOUT_SECONDS.min)
      .max(TEST_TIMEOUT_SECONDS.max)
      .default(TEST_TIMEOUT_SECONDS.default),
  })
  .strict()
  .meta({ id: 'RepositoryTestProfileUpdate' });

/** The result of one pre-publication run of a repository's test profile. */
export const TestReport = z
  .object({
    runner: TestRunner,
    profileVersion: z.number().int().min(0),
    command: z.string(),
    image: z.string(),
    outcome: z.enum(TEST_OUTCOMES),
    tests: z.number().int().min(0).nullable(),
    failed: z.number().int().min(0).nullable(),
    /**
     * Ordinary passes and the skipped, TODO and expected-failure counts (null: the runner does not
     * report it, or printed no complete summary). Absent on reports recorded before they were read.
     */
    passing: z.number().int().min(0).nullable().optional(),
    skipped: z.number().int().min(0).nullable().optional(),
    todo: z.number().int().min(0).nullable().optional(),
    expectedFailures: z.number().int().min(0).nullable().optional(),
    passed: z.boolean(),
    exitCode: z.number().int().nullable(),
    timedOut: z.boolean(),
    logSha256: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'TestReport' });

/**
 * On "Send back": continue the next run from this open pull request of the task, at the head the
 * reviewer saw. A moved head is 409, a closed one 409, a pull request of another task 404.
 */
export const ReworkContinuationRequest = z
  .object({
    pullRequestId: Uuid,
    headSha: z.string().regex(/^[0-9a-f]{40}$/),
  })
  .strict()
  .meta({ id: 'ReworkContinuationRequest' });

/** The pull request a run continues from (pinned at the rework), and its replacement if opened. */
export const RunContinuation = z
  .object({
    transitionId: Uuid,
    pullRequestId: Uuid,
    number: z.number().int().positive(),
    headSha: z.string(),
    headBranch: z.string(),
    baseBranch: z.string(),
    pinnedBy: Uuid,
    pinnedAt: Timestamp,
    replacement: z
      .object({ pullRequestId: Uuid, number: z.number().int().positive(), url: z.string() })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'RunContinuation' });
