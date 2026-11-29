import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * Required named CI checks before merge (ADR-0079): a per-repository list of check-run names,
 * each optionally pinned to the GitHub App that must produce it; the checks a merge approval is
 * bound to; and the state of those checks for an approval.
 */

/** A GitHub App id (GitHub's numeric id, as a string). */
export const GitHubAppId = z.string().regex(/^[1-9][0-9]{0,19}$/, 'must be a GitHub App id');

/** One required check: a check-run name and, where names collide, its producing app. */
export const RequiredCheck = z
  .object({
    name: z.string().min(1).max(200),
    /** Null: any app, as long as only one app reports a run with this name at the head. */
    appId: GitHubAppId.nullable(),
    appSlug: z.string().max(100).nullable(),
  })
  .strict()
  .meta({ id: 'RequiredCheck' });

/** A check name (and producer) seen on a tracked pull request of the repository. */
export const ObservedCheck = z
  .object({
    name: z.string(),
    appId: GitHubAppId.nullable(),
    appSlug: z.string().nullable(),
    /** The pull request whose last read most recently reported it. */
    pullRequestNumber: z.number().int().positive(),
    lastSeenAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ObservedCheck' });

/** A repository's required checks. Version 0 (none stored) or an empty list: no requirement. */
export const RepositoryCheckPolicy = z
  .object({
    repositoryId: Uuid,
    requiredChecks: z.array(RequiredCheck).max(25),
    version: z.number().int().min(0),
    updatedBy: Uuid.nullable(),
    updatedAt: Timestamp.nullable(),
    /** Check names reported on the repository's tracked pull requests (at most 200). */
    observed: z.array(ObservedCheck),
  })
  .strict()
  .meta({ id: 'RepositoryCheckPolicy' });

/** Replaces the required checks (owners and admins); each must have been observed. */
export const RepositoryCheckPolicyUpdate = z
  .object({
    requiredChecks: z
      .array(z.object({ name: z.string().min(1).max(200), appId: GitHubAppId.nullable() }).strict())
      .max(25)
      .refine(
        (cs) => new Set(cs.map((c) => `${c.appId ?? ''}|${c.name}`)).size === cs.length,
        'each required check may be listed once',
      ),
  })
  .strict()
  .meta({ id: 'RepositoryCheckPolicyUpdate' });

/** What a merge approval is bound to: the policy version and digest, and the qualifying runs. */
export const RequiredChecksBinding = z
  .object({
    policyVersion: z.number().int().positive(),
    policyDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    runs: z
      .array(
        z
          .object({
            name: z.string().min(1).max(200),
            appId: GitHubAppId.nullable(),
            checkRunId: z.string().min(1).max(40),
          })
          .strict(),
      )
      .min(1)
      .max(25),
  })
  .strict()
  .meta({ id: 'RequiredChecksBinding' });

/**
 * One requirement's observed result: `passed` (the newest matching run completed with success),
 * `missing` (no matching run), `pending` (the newest is not completed), `not_passed` (completed
 * otherwise: failure, skipped, neutral, cancelled …), `ambiguous` (no app pinned and several apps
 * report the name), `not_read` (no complete read of the head to judge from).
 */
export const RequiredCheckResult = z.enum([
  'passed',
  'missing',
  'pending',
  'not_passed',
  'ambiguous',
  'not_read',
]);

export const RequiredChecksStaleReason = z.enum([
  'policy_changed',
  'head_changed',
  'run_changed',
  'not_bound',
]);

/** The required checks of a merge approval: requirement, bound run and observed result. */
export const RequiredChecksState = z
  .object({
    pullRequestId: Uuid,
    repositoryId: Uuid,
    /** Whether the repository currently requires any check. */
    required: z.boolean(),
    /** not_required, met (every bound run is still the passing newest run), unmet, stale. */
    state: z.enum(['not_required', 'met', 'unmet', 'stale']),
    staleReasons: z.array(RequiredChecksStaleReason),
    policyVersion: z.number().int().min(0),
    boundPolicyVersion: z.number().int().positive().nullable(),
    /** The approved head, and what the last stored read of the pull request covered. */
    headSha: z.string(),
    readHeadSha: z.string().nullable(),
    readCompleteness: z.enum(['complete', 'truncated', 'unavailable']).nullable(),
    checks: z.array(
      z
        .object({
          name: z.string(),
          appId: GitHubAppId.nullable(),
          appSlug: z.string().nullable(),
          result: RequiredCheckResult,
          /** The newest matching run of the last read, when there is one. */
          checkRunId: z.string().nullable(),
          status: z.string().nullable(),
          conclusion: z.string().nullable(),
          url: z.string().nullable(),
          /** The run the approval is bound to (null when unbound). */
          boundCheckRunId: z.string().nullable(),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'RequiredChecksState' });
