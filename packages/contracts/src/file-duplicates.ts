import { z } from 'zod';
import { FileBatchPath, FileBatchStatus } from './file-batches.js';
import { ReviewedOutcome } from './reviewed-operations.js';

/**
 * Cowork 10b (ADR-0226 addendum): find identical files under a project's granted folders and
 * remove duplicates only against a surviving copy. Installations hash the files (verified
 * SHA-256 and size); a reviewed cleanup stages one guarded delete batch per destination folder.
 */

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const Iso = z.string();

export const FILE_DUPLICATE_SCAN_ROOTS = 20;
export const FILE_DUPLICATE_REMOVALS = 50;

export const FileDuplicateScanCreate = z
  .object({ rootHandles: z.array(z.uuid()).min(1).max(FILE_DUPLICATE_SCAN_ROOTS) })
  .strict()
  .refine((v) => new Set(v.rootHandles).size === v.rootHandles.length, {
    message: 'Each folder once',
    path: ['rootHandles'],
  })
  .meta({ id: 'FileDuplicateScanCreate' });
export type FileDuplicateScanCreate = z.infer<typeof FileDuplicateScanCreate>;

export const FileDuplicateCoverage = z
  .object({
    entries: z.number().int().min(0),
    hashedBytes: z.number().int().min(0),
    skippedLarge: z.number().int().min(0),
    unreadable: z.number().int().min(0),
    entryLimit: z.boolean(),
    byteLimit: z.boolean(),
    timeLimit: z.boolean(),
    resultsTruncated: z.boolean(),
  })
  .strict()
  .meta({ id: 'FileDuplicateCoverage' });
export type FileDuplicateCoverage = z.infer<typeof FileDuplicateCoverage>;

export const FileDuplicateScanPart = z
  .object({
    id: z.uuid(),
    installationId: z.uuid(),
    status: z.enum(['queued', 'leased', 'completed', 'failed', 'expired', 'cancelled']),
    outcome: z.enum(['scanned', 'refused', 'expired', 'revoked']).nullable(),
    reason: z.string().nullable(),
    roots: z.array(
      z.object({ rootHandle: z.uuid(), label: z.string(), generation: z.number().int() }).strict(),
    ),
    coverage: FileDuplicateCoverage.nullable(),
  })
  .strict();
export type FileDuplicateScanPart = z.infer<typeof FileDuplicateScanPart>;

export const FileDuplicateMember = z
  .object({
    partId: z.uuid(),
    installationId: z.uuid(),
    rootHandle: z.uuid(),
    label: z.string(),
    generation: z.number().int().min(1),
    path: FileBatchPath,
    /** Opaque file identity: two names of one file (a hard link) share it. */
    fileId: z.string().regex(/^[0-9a-f]{32}$/),
    removable: z.boolean(),
  })
  .strict();
export type FileDuplicateMember = z.infer<typeof FileDuplicateMember>;

export const FileDuplicateGroup = z
  .object({
    digest: Digest,
    sizeBytes: z.number().int().min(1),
    /** Whether the caller can remove copies of this group now, and if not, why. */
    cleanup: z.enum([
      'available',
      'cross_installation',
      'unsupported',
      'not_permitted',
      'unavailable',
    ]),
    members: z.array(FileDuplicateMember).min(2),
  })
  .strict();
export type FileDuplicateGroup = z.infer<typeof FileDuplicateGroup>;

export const FileDuplicateRemovalOutcome = z
  .object({
    operationId: z.uuid(),
    path: FileBatchPath,
    check: z.string().nullable(),
    receipt: z.string().nullable(),
    outcome: ReviewedOutcome.nullable(),
  })
  .strict();

export const FileDuplicateCleanupRecord = z
  .object({
    batchId: z.uuid(),
    status: FileBatchStatus,
    version: z.number().int().min(1),
    rootHandle: z.uuid(),
    label: z.string(),
    survivor: z.object({ rootHandle: z.uuid(), path: FileBatchPath }).strict(),
    reviewDigest: Digest,
    createdAt: Iso,
    removals: z.array(FileDuplicateRemovalOutcome),
  })
  .strict();
export type FileDuplicateCleanupRecord = z.infer<typeof FileDuplicateCleanupRecord>;

export const FileDuplicateScan = z
  .object({
    id: z.uuid(),
    projectId: z.uuid(),
    createdAt: Iso,
    state: z.enum(['scanning', 'complete', 'partial', 'failed']),
    parts: z.array(FileDuplicateScanPart).min(1),
    unscanned: z.array(
      z
        .object({
          rootHandle: z.uuid(),
          label: z.string(),
          reason: z.enum([
            'scanning',
            'not_selected',
            'unsupported',
            'inactive',
            'expired',
            'refused',
            'revoked',
          ]),
        })
        .strict(),
    ),
    groups: z.array(FileDuplicateGroup),
    groupsTruncated: z.boolean(),
    cleanups: z.array(FileDuplicateCleanupRecord),
    writeBack: z.enum(['available', 'unavailable']),
    writePermitted: z.boolean(),
  })
  .strict()
  .meta({ id: 'FileDuplicateScan' });
export type FileDuplicateScan = z.infer<typeof FileDuplicateScan>;

const FileRef = z.object({ rootHandle: z.uuid(), path: FileBatchPath }).strict();

/** The copy to keep and the copies to remove, all from one scan's verified group. */
export const FileDuplicateCleanupRequest = z
  .object({
    survivor: FileRef,
    removals: z.array(FileRef).min(1).max(FILE_DUPLICATE_REMOVALS),
  })
  .strict()
  .meta({ id: 'FileDuplicateCleanupRequest' });
export type FileDuplicateCleanupRequest = z.infer<typeof FileDuplicateCleanupRequest>;

export const FileDuplicateCleanupPreview = z
  .object({
    scanId: z.uuid(),
    reviewDigest: Digest,
    digest: Digest,
    sizeBytes: z.number().int().min(1),
    installationId: z.uuid(),
    survivor: z
      .object({
        rootHandle: z.uuid(),
        label: z.string(),
        generation: z.number().int().min(1),
        path: FileBatchPath,
      })
      .strict(),
    batches: z.array(
      z
        .object({
          rootHandle: z.uuid(),
          label: z.string(),
          generation: z.number().int().min(1),
          removals: z.array(z.object({ path: FileBatchPath, confirmName: z.string() }).strict()),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'FileDuplicateCleanupPreview' });
export type FileDuplicateCleanupPreview = z.infer<typeof FileDuplicateCleanupPreview>;

/** Confirm the reviewed cleanup: every removal named by its exact file name. */
export const FileDuplicateCleanupConfirm = FileDuplicateCleanupRequest.extend({
  reviewDigest: Digest,
  confirmations: z
    .array(
      z
        .object({ rootHandle: z.uuid(), path: FileBatchPath, name: z.string().min(1).max(300) })
        .strict(),
    )
    .max(FILE_DUPLICATE_REMOVALS),
})
  .strict()
  .meta({ id: 'FileDuplicateCleanupConfirm' });
export type FileDuplicateCleanupConfirm = z.infer<typeof FileDuplicateCleanupConfirm>;

export const FileDuplicateCleanup = z
  .object({
    scanId: z.uuid(),
    reviewDigest: Digest,
    batches: z.array(
      z
        .object({
          batchId: z.uuid(),
          rootHandle: z.uuid(),
          label: z.string(),
          operationCount: z.number().int().min(1),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'FileDuplicateCleanup' });
export type FileDuplicateCleanup = z.infer<typeof FileDuplicateCleanup>;

// ------------------------------------------------------------------ installation transport

export const FileDuplicateScanLease = z
  .object({
    scanId: z.uuid(),
    leaseId: z.uuid(),
    input: z
      .object({
        scanId: z.uuid(),
        tenantId: z.uuid(),
        roots: z.array(z.object({ handle: z.uuid(), generation: z.number().int() }).strict()),
      })
      .strict(),
    attempt: z.number().int().min(1),
    leaseExpiresAt: Iso,
  })
  .strict()
  .meta({ id: 'FileDuplicateScanLease' });

export const FileDuplicateScanResult = z
  .object({
    leaseId: z.uuid(),
    result: z
      .object({
        files: z
          .array(
            z
              .object({
                rootHandle: z.uuid(),
                path: FileBatchPath,
                sizeBytes: z.number().int().min(1),
                digest: Digest,
                fileId: z.string().regex(/^[0-9a-f]{32}$/),
              })
              .strict(),
          )
          .max(2000),
        coverage: FileDuplicateCoverage,
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'FileDuplicateScanResult' });

export const FileDuplicateScanFailure = z
  .object({ leaseId: z.uuid(), reason: z.string().min(1).max(300) })
  .strict()
  .meta({ id: 'FileDuplicateScanFailure' });

export const FileDuplicateScanRenew = z
  .object({ leaseId: z.uuid() })
  .strict()
  .meta({ id: 'FileDuplicateScanRenew' });

export const FileDuplicateScanRenewed = z
  .object({ leaseExpiresAt: Iso.nullable() })
  .strict()
  .meta({ id: 'FileDuplicateScanRenewed' });
