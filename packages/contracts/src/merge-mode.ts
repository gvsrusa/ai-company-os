import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * Destination-safe merge mode per repository (ADR-0082): who completes an approved merge, the
 * binding a merge approval carries, and what an approval page shows for completion.
 */

/**
 * `direct`: the platform calls GitHub's merge API after re-reading the head, the destination
 * and required checks (a retarget or a new run between the last read and the merge call is
 * not seen). `external`: a person completes the merge on GitHub; the platform makes no merge
 * call and records the merge only once it observes it at the approved head and destination.
 */
export const MergeMode = z.enum(['direct', 'external']);

/**
 * Whether GitHub itself enforces the required checks on the destination branch. The GitHub
 * connection cannot read branch rules, so this is always `unknown` until it can be verified.
 */
export const ProviderCiEnforcement = z.enum(['unknown']);

/** A repository's merge mode. Version 0: none stored (`direct`). */
export const RepositoryMergeMode = z
  .object({
    repositoryId: Uuid,
    mode: MergeMode,
    version: z.number().int().min(0),
    updatedBy: Uuid.nullable(),
    updatedAt: Timestamp.nullable(),
    providerCiEnforcement: ProviderCiEnforcement,
    /** On a change: the open merge requests of the repository that were revoked by it. */
    invalidatedRequestIds: z.array(Uuid).optional(),
  })
  .strict()
  .meta({ id: 'RepositoryMergeMode' });

/** Replaces the merge mode (owners and admins; If-Match, "0" while none is stored). */
export const RepositoryMergeModeUpdate = z
  .object({ mode: MergeMode })
  .strict()
  .meta({ id: 'RepositoryMergeModeUpdate' });

/** What a merge approval binds: the stored mode and its version (absent: direct, version 0). */
export const MergeModeBinding = z
  .object({ mode: MergeMode, version: z.number().int().positive() })
  .strict()
  .meta({ id: 'MergeModeBinding' });

/** How an approved merge is completed, for the approval page (ADR-0082). */
export const MergeCompletion = z
  .object({
    pullRequestId: Uuid,
    repositoryId: Uuid,
    /** The mode and version the request is bound to (version 0: none stored when raised). */
    mode: MergeMode,
    boundVersion: z.number().int().min(0),
    currentMode: MergeMode,
    currentVersion: z.number().int().min(0),
    /** `stale`: the repository's mode changed after the request was raised. */
    state: z.enum(['current', 'stale']),
    owner: z.string(),
    repo: z.string(),
    number: z.number().int().positive(),
    headSha: z.string(),
    baseBranch: z.string(),
    /** The pull request on GitHub, where an external completion happens. */
    providerUrl: z.string().url(),
    /** The named checks the request is bound to (with their approved runs). */
    requiredChecks: z.array(
      z.object({ name: z.string(), appId: z.string().nullable(), checkRunId: z.string() }).strict(),
    ),
    providerCiEnforcement: ProviderCiEnforcement,
  })
  .strict()
  .meta({ id: 'MergeCompletion' });
