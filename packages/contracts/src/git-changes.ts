import { z } from 'zod';
import { FileBatchPath } from './file-batches.js';
import { ReviewedOutcome, ReviewedState } from './reviewed-operations.js';
import { RunFileDiff } from './run-files.js';

/**
 * Cowork 10c (ADR-0235): review and change the index of one granted Git worktree. An inspection
 * runs on the folder's own installation (`git-index-v1`) and reports worktrees, HEAD (or unborn),
 * the branch (or detached), an index checksum, and each changed path with its HEAD, index and
 * working states and exact bounded diffs. A reviewed change stages, unstages or discards exactly
 * the selected paths of one worktree; each path ends with one receipt.
 */

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const Iso = z.string();
const Hex32 = z.string().regex(/^[0-9a-f]{32}$/);
const Checksum = z.union([z.literal('absent'), Digest]);

export const GIT_CHANGE_PATHS = 200;

export const GitInspectionCreate = z.object({}).strict().meta({ id: 'GitInspectionCreate' });
export type GitInspectionCreate = z.infer<typeof GitInspectionCreate>;

export const GitUnsupportedReason = z.enum([
  'binary',
  'truncated',
  'conflicted',
  'submodule',
  'symlink',
  'unsupported',
  'unreadable',
]);
export type GitUnsupportedReason = z.infer<typeof GitUnsupportedReason>;

export const GitHead = z
  .object({
    state: z.enum(['commit', 'unborn']),
    oid: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .nullable(),
    /** Null when HEAD is detached (or unborn without a branch name). */
    branch: z.string().min(1).max(255).nullable(),
  })
  .strict()
  .meta({ id: 'GitHead' });
export type GitHead = z.infer<typeof GitHead>;

/** One changed path: staged (HEAD → index) and unstaged (index → working) changes. */
export const GitEntry = z
  .object({
    path: FileBatchPath,
    staged: z.enum(['M', 'A', 'D', 'T']).nullable(),
    unstaged: z.enum(['M', 'D', 'T', '?']).nullable(),
    head: ReviewedState,
    index: ReviewedState,
    working: ReviewedState,
    stagedDiff: RunFileDiff.nullable(),
    unstagedDiff: RunFileDiff.nullable(),
    /** Why there is no exact diff: such a path can be inspected but not changed here. */
    unsupported: GitUnsupportedReason.nullable(),
  })
  .strict()
  .meta({ id: 'GitEntry' });
export type GitEntry = z.infer<typeof GitEntry>;

export const GitWorktree = z
  .object({
    id: Hex32,
    /** Relative to the folder; empty for the folder itself. */
    path: z.union([z.literal(''), FileBatchPath]),
    repositoryId: Hex32,
    head: GitHead,
    indexChecksum: Checksum,
    entries: z.array(GitEntry).max(200),
    truncated: z.boolean(),
  })
  .strict()
  .meta({ id: 'GitWorktree' });
export type GitWorktree = z.infer<typeof GitWorktree>;

export const GitInspection = z
  .object({ worktrees: z.array(GitWorktree).max(20) })
  .strict()
  .meta({ id: 'GitInspection' });
export type GitInspection = z.infer<typeof GitInspection>;

export const GitAction = z.enum(['stage', 'unstage', 'discard']);
export type GitAction = z.infer<typeof GitAction>;

export const GitPathReceipt = z
  .object({
    reference: z.string().min(1).max(64),
    path: FileBatchPath,
    outcome: ReviewedOutcome,
    status: z.string().min(1).max(40),
    observed: ReviewedState.nullable(),
    reason: z.string().min(1).max(300).nullable(),
  })
  .strict()
  .meta({ id: 'GitPathReceipt' });
export type GitPathReceipt = z.infer<typeof GitPathReceipt>;

export const GitAttemptStatus = z.enum([
  'queued',
  'leased',
  'completed',
  'failed',
  'expired',
  'cancelled',
]);
export const GitAttemptOutcome = z.enum([
  'inspected',
  'applied',
  'partial',
  'refused',
  'reconciliation',
  'expired',
  'revoked',
]);

export const GitIndexAttempt = z
  .object({
    id: z.uuid(),
    kind: z.enum(['inspect', 'mutate']),
    projectId: z.uuid(),
    rootHandle: z.uuid(),
    rootLabel: z.string(),
    generation: z.number().int().min(1),
    installationId: z.uuid(),
    status: GitAttemptStatus,
    outcome: GitAttemptOutcome.nullable(),
    reason: z.string().nullable(),
    attempt: z.number().int().min(0),
    createdAt: Iso,
    finishedAt: Iso.nullable(),
    /** A completed inspection's worktrees. */
    inspection: GitInspection.nullable(),
    /** A change: what was reviewed and one receipt per path once the installation answered. */
    mutation: z
      .object({
        inspectionId: z.uuid(),
        action: GitAction,
        worktreeId: Hex32,
        worktree: z.string(),
        head: z.string(),
        indexChecksum: Checksum,
        reviewDigest: Digest,
        paths: z.array(z.object({ reference: z.string(), path: FileBatchPath }).strict()),
        receipts: z.array(GitPathReceipt),
        indexChecksumAfter: Checksum.nullable(),
      })
      .strict()
      .nullable(),
    /** Changes reviewed from this inspection, newest first. */
    changes: z
      .array(
        z
          .object({
            id: z.uuid(),
            action: GitAction,
            status: GitAttemptStatus,
            outcome: GitAttemptOutcome.nullable(),
            createdAt: Iso,
          })
          .strict(),
      )
      .max(20),
    /** Whether the caller may change this folder's worktrees now. */
    mutationAvailability: z.enum(['available', 'not_permitted', 'unsupported', 'unavailable']),
  })
  .strict()
  .meta({ id: 'GitIndexAttempt' });
export type GitIndexAttempt = z.infer<typeof GitIndexAttempt>;

export const GitChangeRequest = z
  .object({
    worktreeId: Hex32,
    action: GitAction,
    /** Exactly the reviewed paths; "all" is every listed path, enumerated. */
    paths: z.array(FileBatchPath).min(1).max(GIT_CHANGE_PATHS),
  })
  .strict()
  .refine((v) => new Set(v.paths).size === v.paths.length, {
    message: 'Each path once',
    path: ['paths'],
  })
  .meta({ id: 'GitChangeRequest' });
export type GitChangeRequest = z.infer<typeof GitChangeRequest>;

export const GitChangePreview = z
  .object({
    inspectionId: z.uuid(),
    rootHandle: z.uuid(),
    rootLabel: z.string(),
    generation: z.number().int().min(1),
    action: GitAction,
    worktree: z.object({ id: Hex32, path: z.string(), head: GitHead }).strict(),
    head: z.string(),
    indexChecksum: Checksum,
    reviewDigest: Digest,
    paths: z.array(
      z
        .object({
          reference: z.string(),
          path: FileBatchPath,
          head: ReviewedState,
          index: ReviewedState,
          working: ReviewedState,
          before: ReviewedState,
          after: ReviewedState,
          /** Discarding an untracked file removes it: it needs its own typed confirmation. */
          removesUntracked: z.boolean(),
          confirmName: z.string().nullable(),
          diff: RunFileDiff,
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'GitChangePreview' });
export type GitChangePreview = z.infer<typeof GitChangePreview>;

export const GitChangeConfirm = z
  .object({
    worktreeId: Hex32,
    action: GitAction,
    paths: z.array(FileBatchPath).min(1).max(GIT_CHANGE_PATHS),
    reviewDigest: Digest,
    confirmations: z
      .array(z.object({ path: FileBatchPath, name: z.string() }).strict())
      .max(GIT_CHANGE_PATHS),
  })
  .strict()
  .meta({ id: 'GitChangeConfirm' });
export type GitChangeConfirm = z.infer<typeof GitChangeConfirm>;

// ------------------------------------------------------------------ installation transport

export const GitIndexLease = z
  .object({
    attemptId: z.uuid(),
    leaseId: z.uuid(),
    kind: z.enum(['inspect', 'mutate']),
    /** Inspect: `{attemptId, tenantId, kind, handle, generation}`; mutate adds the reviewed
     * instruction `{installationId, action, worktreeId, worktree, head, indexChecksum,
     * reviewDigest, paths: [{reference, path, head, index, working}]}`. */
    input: z.record(z.string(), z.unknown()),
    attempt: z.number().int().min(1),
    leaseExpiresAt: Iso,
  })
  .strict()
  .meta({ id: 'GitIndexLease' });

export const GitIndexResult = z
  .object({
    leaseId: z.uuid(),
    result: z.union([
      GitInspection,
      z
        .object({
          receipts: z
            .array(
              z
                .object({
                  reference: z.string().min(1).max(64),
                  outcome: ReviewedOutcome,
                  status: z.string().regex(/^[a-z_]{1,40}$/),
                  observed: ReviewedState.nullable(),
                  reason: z.string().min(1).max(300).nullable(),
                })
                .strict(),
            )
            .max(GIT_CHANGE_PATHS),
          indexChecksum: Checksum,
        })
        .strict(),
    ]),
  })
  .strict()
  .meta({ id: 'GitIndexResult' });

export const GitIndexFailure = z
  .object({ leaseId: z.uuid(), reason: z.string().min(1).max(300) })
  .strict()
  .meta({ id: 'GitIndexFailure' });

export const GitIndexRenew = z.object({ leaseId: z.uuid() }).strict().meta({ id: 'GitIndexRenew' });
export const GitIndexRenewed = z
  .object({ leaseExpiresAt: Iso.nullable() })
  .strict()
  .meta({ id: 'GitIndexRenewed' });
