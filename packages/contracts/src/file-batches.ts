import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * ADR-0226 (Cowork 10): reviewed file batches on a registered private root. An owner or admin
 * opts one installation in as a dedicated host and grants a project `stage` and `publish`
 * separately; a project writer proposes move, merge and delete operations by relative path; the
 * root's installation stages them (before/after manifest of digests, never bytes) and publishes
 * exactly the selected, confirmed operations with one receipt per path. Write-back stays not yet
 * qualified for production (`writeBack`).
 */

export const FILE_BATCH_OPERATIONS = 50;
export const FILE_BATCH_MERGE_SOURCES = 20;

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
/** A revision of a destination: its digest, or `absent` when nothing is there. */
const Revision = z.union([z.literal('absent'), Digest]);
const WriteBack = z.enum(['available', 'unavailable']);

/** A relative path inside a root: no `.`/`..`, leading or trailing `/`, `//`, backslash or
 * control characters (the database applies the same rule). */
export const FileBatchPath = z
  .string()
  .min(1)
  .max(300)
  .refine(
    (p) =>
      !p.startsWith('/') &&
      !p.endsWith('/') &&
      p.split('/').every((c) => c !== '' && c !== '.' && c !== '..') &&
      !/[\p{Cc}\\]/u.test(p),
    'A relative path inside the folder',
  );

// ------------------------------------------------------------------ write decisions

export const FolderWriteOptIn = z
  .object({ dedicated: z.boolean() })
  .strict()
  .meta({ id: 'FolderWriteOptIn' });
export type FolderWriteOptIn = z.infer<typeof FolderWriteOptIn>;

export const FolderWriteOptInResult = z
  .object({ installationId: Uuid, dedicated: z.boolean(), version: z.number().int().min(0) })
  .strict()
  .meta({ id: 'FolderWriteOptInResult' });

export const FolderWriteCapability = z.enum(['stage', 'publish']);
export type FolderWriteCapability = z.infer<typeof FolderWriteCapability>;

export const FolderWriteGrantUpdate = z
  .object({ installationId: Uuid })
  .strict()
  .meta({ id: 'FolderWriteGrantUpdate' });

/** Why a write grant does or does not work now. */
export const FolderWriteGrantState = z.enum([
  'active',
  'revoked',
  'replaced',
  'installation_revoked',
  'not_dedicated',
]);

export const FolderWriteGrant = z
  .object({
    projectId: Uuid,
    projectName: z.string(),
    rootHandle: Uuid,
    label: z.string(),
    capability: FolderWriteCapability,
    installationId: Uuid,
    version: z.number().int().min(1),
    state: FolderWriteGrantState,
    grantedAt: Timestamp,
    revokedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'FolderWriteGrant' });
export type FolderWriteGrant = z.infer<typeof FolderWriteGrant>;

export const FolderWriteSettings = z
  .object({
    companyId: Uuid,
    writeBack: WriteBack,
    installations: z.array(
      z
        .object({
          installationId: Uuid,
          poolId: Uuid,
          poolName: z.string(),
          status: z.enum(['active', 'revoked']),
          online: z.boolean(),
          dedicated: z.boolean(),
          /** 0 before the first opt-in (the If-Match token). */
          version: z.number().int().min(0),
        })
        .strict(),
    ),
    grants: z.array(FolderWriteGrant),
  })
  .strict()
  .meta({ id: 'FolderWriteSettings' });
export type FolderWriteSettings = z.infer<typeof FolderWriteSettings>;

// ------------------------------------------------------------------ proposing and staging

/** What a person proposes directly; ADR-0219 addendum (09b) adds `import` (an intake pin) and
 * `copy`, staged only through their own endpoints. */
export const FileBatchProposedKind = z.enum(['move', 'merge', 'delete']);
export const FileBatchOperationKind = z.enum(['move', 'merge', 'delete', 'import', 'copy']);

export const FileBatchProposedOperation = z
  .object({
    kind: FileBatchProposedKind,
    sources: z.array(FileBatchPath).min(1).max(FILE_BATCH_MERGE_SOURCES),
    destination: FileBatchPath.nullable().optional(),
  })
  .strict()
  .superRefine((o, ctx) => {
    if (o.kind !== 'merge' && o.sources.length !== 1)
      ctx.addIssue({ code: 'custom', path: ['sources'], message: 'Exactly one source' });
    if (o.kind === 'delete' && o.destination != null)
      ctx.addIssue({
        code: 'custom',
        path: ['destination'],
        message: 'A delete has no destination',
      });
    if (o.kind !== 'delete' && o.destination == null)
      ctx.addIssue({ code: 'custom', path: ['destination'], message: 'A destination is required' });
  });
export type FileBatchProposedOperation = z.infer<typeof FileBatchProposedOperation>;

export const FileBatchCreate = z
  .object({
    title: z
      .string()
      .min(1)
      .max(120)
      .refine((s) => s.trim() === s && !/\p{Cc}/u.test(s), 'No control characters or padding'),
    operations: z.array(FileBatchProposedOperation).min(1).max(FILE_BATCH_OPERATIONS),
  })
  .strict()
  .meta({ id: 'FileBatchCreate' });
export type FileBatchCreate = z.infer<typeof FileBatchCreate>;

/**
 * What the installation found when it staged an operation: `ready` (destination absent),
 * `overwrite` (replaces an existing destination; confirm by name), `delete` (confirm by name),
 * `collision` (same or case-only-different destination, or a destination that is another
 * operation's source), `source_missing`, `refused` (a link, a folder, outside the root) or
 * `unsupported` (too large).
 */
export const FileBatchCheck = z.enum([
  'ready',
  'overwrite',
  'delete',
  'collision',
  'source_missing',
  'refused',
  'unsupported',
]);
export type FileBatchCheck = z.infer<typeof FileBatchCheck>;

export const FileBatchStatus = z.enum([
  'staging',
  'staged',
  'stage_failed',
  'publishing',
  'reconciling',
  'published',
  'partial',
  'reconciliation_required',
  'discarded',
]);
export type FileBatchStatus = z.infer<typeof FileBatchStatus>;

/** One path's outcome. `pending`: the attempt has not reported it (yet). */
export const FileBatchReceiptStatus = z.enum([
  'pending',
  'applied',
  'untouched',
  'changed_source',
  'changed_destination',
  'refused',
  'needs_inspection',
]);
export type FileBatchReceiptStatus = z.infer<typeof FileBatchReceiptStatus>;

/** One row of the before/after manifest. */
export const FileBatchOperation = z
  .object({
    id: Uuid,
    ordinal: z.number().int().min(1),
    kind: FileBatchOperationKind,
    sources: z.array(z.object({ path: z.string(), digest: Digest.nullable() }).strict()),
    destination: z.string().nullable(),
    destinationBefore: Revision.nullable(),
    output: z
      .object({ digest: Digest, sizeBytes: z.number().int().min(0) })
      .strict()
      .nullable(),
    /** Null until staged. */
    check: FileBatchCheck.nullable(),
    checkReason: z.string().nullable(),
    /** The exact name to type to confirm an overwrite or delete. */
    confirmName: z.string().nullable(),
    latestReceipt: FileBatchReceiptStatus.nullable(),
  })
  .strict();
export type FileBatchOperation = z.infer<typeof FileBatchOperation>;

export const FileBatchReceipt = z
  .object({
    operationId: Uuid,
    status: FileBatchReceiptStatus,
    destinationAfter: Revision.nullable(),
    reason: z.string().nullable(),
    confirmation: z.string().nullable(),
    reportedAt: Timestamp.nullable(),
  })
  .strict();
export type FileBatchReceipt = z.infer<typeof FileBatchReceipt>;

export const FileBatchAttempt = z
  .object({
    id: Uuid,
    number: z.number().int().min(1),
    kind: z.enum(['stage', 'publish', 'reconcile']),
    status: z.enum(['queued', 'leased', 'completed', 'failed', 'expired', 'cancelled']),
    outcome: z
      .enum([
        'staged',
        'stage_failed',
        'applied',
        'partial',
        'not_applied',
        'reconciled',
        'refused',
        'revoked',
        'expired',
      ])
      .nullable(),
    reason: z.string().nullable(),
    actorId: Uuid,
    /** Publication only: the digest binding the manifest, selection and confirmations. */
    selectionDigest: Digest.nullable(),
    leases: z.number().int().min(0),
    createdAt: Timestamp,
    finishedAt: Timestamp.nullable(),
    receipts: z.array(FileBatchReceipt),
  })
  .strict();
export type FileBatchAttempt = z.infer<typeof FileBatchAttempt>;

export const FileBatch = z
  .object({
    id: Uuid,
    projectId: Uuid,
    projectName: z.string(),
    companyId: Uuid,
    title: z.string(),
    rootHandle: Uuid,
    label: z.string(),
    rootGeneration: z.number().int(),
    installationId: Uuid,
    installationOnline: z.boolean(),
    status: FileBatchStatus,
    /** The If-Match token for publish, reconcile and discard. */
    version: z.number().int().min(1),
    manifestDigest: Digest.nullable(),
    reason: z.string().nullable(),
    createdBy: Uuid,
    createdAt: Timestamp,
    stagedAt: Timestamp.nullable(),
    updatedAt: Timestamp,
    writeBack: WriteBack,
    /** The folder is still the one the batch was staged on (generation, installation). */
    rootCurrent: z.boolean(),
    publishPermitted: z.boolean(),
    stagePermitted: z.boolean(),
    operations: z.array(FileBatchOperation),
    attempts: z.array(FileBatchAttempt),
  })
  .strict()
  .meta({ id: 'FileBatch' });
export type FileBatch = z.infer<typeof FileBatch>;

export const FileBatchSummary = z
  .object({
    id: Uuid,
    projectId: Uuid,
    projectName: z.string(),
    title: z.string(),
    status: FileBatchStatus,
    version: z.number().int().min(1),
    rootHandle: Uuid,
    label: z.string(),
    operationCount: z.number().int().min(0),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict();
export type FileBatchSummary = z.infer<typeof FileBatchSummary>;

export const FileBatchList = z
  .object({ companyId: Uuid, writeBack: WriteBack, items: z.array(FileBatchSummary) })
  .strict()
  .meta({ id: 'FileBatchList' });

// ------------------------------------------------------------------ reviewing and publishing

/** Publish the selected operations of the reviewed manifest; every overwrite and delete needs
 * its exact file name. Requires `If-Match` (batch version) and an `Idempotency-Key`. */
export const FileBatchPublish = z
  .object({
    manifestDigest: Digest,
    operations: z.array(Uuid).min(1).max(FILE_BATCH_OPERATIONS),
    confirmations: z
      .array(z.object({ operationId: Uuid, name: z.string().min(1).max(300) }).strict())
      .max(FILE_BATCH_OPERATIONS)
      .optional(),
  })
  .strict()
  .meta({ id: 'FileBatchPublish' });
export type FileBatchPublish = z.infer<typeof FileBatchPublish>;

export const FileBatchEmpty = z.object({}).strict().meta({ id: 'FileBatchEmpty' });

// ------------------------------------------------------------------ installation transport

export const FileBatchLeaseRequest = z
  .object({ waitSeconds: z.number().int().min(0).max(20).optional() })
  .strict()
  .meta({ id: 'FileBatchLeaseRequest' });

export const FileBatchLease = z
  .object({
    attemptId: Uuid,
    leaseId: Uuid,
    kind: z.enum(['stage', 'publish', 'reconcile']),
    input: z
      .object({
        attemptId: Uuid,
        batchId: Uuid,
        tenantId: Uuid,
        kind: z.enum(['stage', 'publish', 'reconcile']),
        handle: Uuid,
        generation: z.number().int(),
        manifestDigest: Digest.nullable(),
        selectionDigest: Digest.nullable(),
        /** Stage: `{operationId, kind, sources, destination}`; publish/reconcile:
         * `{operationId, confirmation}`. */
        operations: z.array(z.record(z.string(), z.unknown())),
        /** Cowork 10b: duplicate removals carry the copy to keep, rechecked before each one. */
        survivorGuard: z
          .object({
            handle: Uuid,
            generation: z.number().int(),
            path: z.string().min(1),
            digest: Digest,
            sizeBytes: z.number().int().min(1),
          })
          .strict()
          .optional(),
      })
      .strict(),
    attempt: z.number().int().min(1),
    leaseExpiresAt: Timestamp,
  })
  .strict()
  .meta({ id: 'FileBatchLease' });

export const FileBatchRenew = z.object({ leaseId: Uuid }).strict().meta({ id: 'FileBatchRenew' });

export const FileBatchRenewed = z
  .object({ leaseExpiresAt: Timestamp.nullable(), proceed: z.boolean() })
  .strict()
  .meta({ id: 'FileBatchRenewed' });

export const FileBatchReceiptReport = z
  .object({
    leaseId: Uuid,
    receipt: z
      .object({
        operationId: Uuid,
        status: FileBatchReceiptStatus.exclude(['pending']),
        destinationAfter: Revision.nullable(),
        reason: z.string().min(1).max(300).nullable(),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'FileBatchReceiptReport' });

/** `proceed: false`: the grant, folder or installation changed; stop before the next change. */
export const FileBatchReceiptAck = z
  .object({ proceed: z.boolean() })
  .strict()
  .meta({ id: 'FileBatchReceiptAck' });

export const FileBatchAnswer = z
  .object({
    leaseId: Uuid,
    /** Stage: `{manifestDigest, operations:[{operationId, sourceDigests, destinationBefore,
     * output, check, reason}]}`; publish/reconcile: `{}` after every receipt was reported. */
    result: z.record(z.string(), z.unknown()),
  })
  .strict()
  .meta({ id: 'FileBatchAnswer' });

export const FileBatchFailure = z
  .object({ leaseId: Uuid, reason: z.string().min(1).max(300) })
  .strict()
  .meta({ id: 'FileBatchFailure' });
