import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/** ADR-0167: how one read-only check of a run's branch and pull request came out. */
export const PUBLICATION_CHECK_OUTCOMES = [
  'verified',
  'branch_without_pull_request',
  'branch_missing',
  'branch_other_parent',
  'branch_other_tree',
  'pull_request_head_moved',
  'pull_request_retargeted',
  'pull_request_closed',
  'pull_request_other_repository',
  'provider_unavailable',
  'incomplete_response',
] as const;

/** Why no check can be made for the run (the refusal is shown instead of the button). */
export const PUBLICATION_CHECK_REFUSALS = [
  /** The run has not ended. */
  'not_terminal',
  /** No publication was authorized: nothing could have reached the provider. */
  'no_publication',
  /** A pull request was recorded for the run: its evidence already says what exists. */
  'pull_request_recorded',
  /** The run recorded no prepared workspace or no final files to compare. */
  'nothing_to_compare',
  /** A recorded file is missing or does not hold its digest: no expected tree. */
  'artifact_unverified',
  /** The run has no GitHub repository with an active connection. */
  'no_connection',
] as const;

const Sha = z.string().regex(/^[0-9a-f]{40}$/);
const Comparison = z.enum(['match', 'mismatch', 'unknown']);

/** One dated observation (append-only; only `verified` carries the pull request link). */
export const RunPublicationCheck = z
  .object({
    id: Uuid,
    outcome: z.enum(PUBLICATION_CHECK_OUTCOMES),
    /** Whether the observation settles the publication: only a verified pull request does. */
    effect: z.enum(['verified', 'mismatch', 'unresolved']),
    /** The publication attempt checked (its authorization's sequence in the run). */
    attemptSeq: z.number().int().min(0),
    branch: z.string(),
    expected: z.object({ baseSha: Sha, treeSha: Sha.nullable(), baseBranch: z.string() }).strict(),
    observed: z
      .object({
        branchSha: Sha.nullable(),
        treeSha: Sha.nullable(),
        parents: z.array(Sha).nullable(),
        pullRequest: z
          .object({
            number: z.number().int().positive(),
            url: z.string(),
            state: z.enum(['open', 'closed', 'merged']),
            headSha: z.string(),
            baseBranch: z.string(),
          })
          .strict()
          .nullable(),
        pullRequests: z.number().int().min(0).nullable(),
      })
      .strict(),
    comparison: z
      .object({ parent: Comparison, tree: Comparison, head: Comparison, target: Comparison })
      .strict(),
    /** Provider text explaining an unresolved read (untrusted plain text), or null. */
    detail: z.string().nullable(),
    /** The exact pull request, only when verified. */
    pullRequest: z
      .object({ number: z.number().int().positive(), url: z.string() })
      .strict()
      .nullable(),
    checkedBy: Uuid,
    startedAt: Timestamp,
    checkedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'RunPublicationCheck' });

/**
 * ADR-0170: "Attach verified PR to task". The pull request and head the person saw on the
 * verified check; the API compares the provider again before anything is recorded.
 */
export const PublicationEvidenceAttach = z
  .object({ pullRequestNumber: z.number().int().positive(), headSha: Sha })
  .strict()
  .meta({ id: 'PublicationEvidenceAttach' });

/**
 * ADR-0170: a verified publication check attached to the run's task as dated evidence. It says
 * what GitHub held when compared again at `observedAt`; it is not the run's recorded
 * publication and changes no run outcome, test result, acceptance or merge decision.
 */
export const TaskPublicationEvidence = z
  .object({
    id: Uuid,
    /** The task evidence record (citable in review like any other task evidence). */
    evidenceId: Uuid,
    taskId: Uuid,
    runId: Uuid,
    attemptSeq: z.number().int().min(0),
    /** `owner/name` of the repository compared. */
    repository: z.string(),
    pullRequest: z.object({ number: z.number().int().positive(), url: z.string() }).strict(),
    headSha: Sha,
    baseSha: Sha,
    treeSha: Sha.nullable(),
    branch: z.string(),
    /** The verified check the person attached, and the fresh comparison made at attachment. */
    selectedCheckId: Uuid,
    observationCheckId: Uuid,
    /** When the fresh comparison read GitHub (the database's clock). */
    observedAt: Timestamp,
    attachedBy: Uuid,
    attachedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'TaskPublicationEvidence' });

/** ADR-0167: whether a run's publication can be checked on GitHub, and its observations. */
export const RunPublicationChecks = z
  .object({
    runId: Uuid,
    checkable: z.boolean(),
    refusal: z
      .object({ code: z.enum(PUBLICATION_CHECK_REFUSALS), message: z.string() })
      .strict()
      .nullable(),
    /** The latest publication attempt (its authorization), when there is one. */
    attempt: z
      .object({ seq: z.number().int().min(0), authorizedAt: Timestamp })
      .strict()
      .nullable(),
    /** Newest first, at most 20. */
    checks: z.array(RunPublicationCheck).max(20),
    checkCount: z.number().int().min(0),
    /** ADR-0170: verified pull requests attached to the task from this run, newest first. */
    attachments: z.array(TaskPublicationEvidence).max(20),
  })
  .strict()
  .meta({ id: 'RunPublicationChecks' });
