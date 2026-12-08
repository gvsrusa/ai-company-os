import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { FileBatchPath } from './file-batches.js';

/**
 * ADR-0219 addendum (Cowork 09b): send files to a granted root's installation and navigate every
 * root granted to a project. An intake declares each file first (relative name, observed type,
 * expected size and digest); the bytes then pass through the deployment's approved private path
 * to the root's installation, which verifies and pins them in its own private state (never in the
 * customer root). The default is a pinned attachment; an explicit Save to project folder stages a
 * separate reviewed file batch (ADR-0226) of `import` operations. A copy, within a root or between
 * two roots of the same installation, is also a reviewed batch. Host paths and bytes never reach
 * the database.
 */

export const FOLDER_INTAKE_ITEMS = 20;
export const FOLDER_INTAKE_ITEM_BYTES = 16 * 1024 * 1024;
export const FOLDER_INTAKE_TOTAL_BYTES = 64 * 1024 * 1024;
export const FOLDER_INTAKE_DEPTH = 8;
export const FOLDER_EXPLORER_PAGE = 50;

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const Delivery = z.enum(['available', 'unavailable']);
const Title = z
  .string()
  .min(1)
  .max(120)
  .refine((s) => s.trim() === s && !/\p{Cc}/u.test(s), 'No control characters or padding');

/** A file name relative to the intake (folders dropped or pasted keep their structure). */
export const FolderIntakeName = FileBatchPath.refine(
  (p) => p.split('/').length <= FOLDER_INTAKE_DEPTH,
  `At most ${FOLDER_INTAKE_DEPTH} levels deep`,
);

/** A directory inside the root; '' is the root itself. */
export const FolderIntakeDirectory = z.union([z.literal(''), FileBatchPath]);

/** The MIME type the browser observed, lower-cased; `application/octet-stream` when unknown. */
export const FolderObservedType = z
  .string()
  .regex(/^[a-z0-9][a-z0-9.+-]{0,62}\/[a-z0-9][a-z0-9.+-]{0,62}$/);

/** What an installation's worker reports it can do. An unreported installation has none. */
export const FolderCapability = z.enum(['intake-v1', 'batch-ops-v2']);
export type FolderCapability = z.infer<typeof FolderCapability>;

// ------------------------------------------------------------------ installation transport

export const FolderCapabilitiesReport = z
  .object({ capabilities: z.array(z.string().min(1).max(40)).max(16) })
  .strict()
  .meta({ id: 'FolderCapabilitiesReport' });

export const FolderCapabilitiesRecorded = z
  .object({ installationId: Uuid, capabilities: z.array(FolderCapability) })
  .strict()
  .meta({ id: 'FolderCapabilitiesRecorded' });

export const FolderIntakeLeaseRequest = z
  .object({ waitSeconds: z.number().int().min(0).max(20).optional() })
  .strict()
  .meta({ id: 'FolderIntakeLeaseRequest' });

export const FolderIntakeDirection = z.enum(['upload', 'download']);

export const FolderIntakeLease = z
  .object({
    transferId: Uuid,
    leaseId: Uuid,
    direction: FolderIntakeDirection,
    input: z
      .object({
        transferId: Uuid,
        tenantId: Uuid,
        direction: FolderIntakeDirection,
        handle: Uuid,
        generation: z.number().int(),
        itemId: Uuid,
        sizeBytes: z.number().int().min(0),
        digest: Digest,
      })
      .strict(),
    attempt: z.number().int().min(1),
    leaseExpiresAt: Timestamp,
  })
  .strict()
  .meta({ id: 'FolderIntakeLease' });

export const FolderIntakeRenew = z
  .object({ leaseId: Uuid })
  .strict()
  .meta({ id: 'FolderIntakeRenew' });

export const FolderIntakeRenewed = z
  .object({ leaseExpiresAt: Timestamp.nullable() })
  .strict()
  .meta({ id: 'FolderIntakeRenewed' });

export const FolderIntakeAnswer = z
  .object({
    leaseId: Uuid,
    result: z.object({ sizeBytes: z.number().int().min(0), digest: Digest }).strict(),
  })
  .strict()
  .meta({ id: 'FolderIntakeAnswer' });

export const FolderIntakeFailure = z
  .object({
    leaseId: Uuid,
    outcome: z.enum(['refused', 'changed', 'missing', 'unavailable', 'unsupported']),
    reason: z.string().min(1).max(300),
  })
  .strict()
  .meta({ id: 'FolderIntakeFailure' });

// ------------------------------------------------------------------ declaring an intake

export const FolderIntakeIntent = z.enum(['attachment', 'project_save']);
export type FolderIntakeIntent = z.infer<typeof FolderIntakeIntent>;

export const FolderIntakeDeclaredItem = z
  .object({
    name: FolderIntakeName,
    observedType: FolderObservedType,
    sizeBytes: z.number().int().min(0).max(FOLDER_INTAKE_ITEM_BYTES),
    digest: Digest,
  })
  .strict();
export type FolderIntakeDeclaredItem = z.infer<typeof FolderIntakeDeclaredItem>;

export const FolderIntakeCreate = z
  .object({
    rootHandle: Uuid,
    intent: FolderIntakeIntent,
    /** The reviewed destination directory of a project save; null for an attachment. */
    destination: FolderIntakeDirectory.nullable(),
    items: z.array(FolderIntakeDeclaredItem).min(1).max(FOLDER_INTAKE_ITEMS),
  })
  .strict()
  .superRefine((v, ctx) => {
    if ((v.intent === 'project_save') !== (v.destination !== null))
      ctx.addIssue({
        code: 'custom',
        path: ['destination'],
        message: 'A project save names its destination; an attachment does not',
      });
  })
  .meta({ id: 'FolderIntakeCreate' });
export type FolderIntakeCreate = z.infer<typeof FolderIntakeCreate>;

/** A preview accepts any declared names and sizes and reports, per file, whether it can be sent. */
export const FolderIntakePreviewRequest = z
  .object({
    rootHandle: Uuid,
    intent: FolderIntakeIntent,
    destination: z.string().max(300).nullable(),
    items: z
      .array(
        z
          .object({
            name: z.string().min(1).max(1000),
            observedType: z.string().max(200),
            sizeBytes: z.number().int().min(0),
            digest: Digest,
          })
          .strict(),
      )
      .min(1)
      .max(FOLDER_INTAKE_ITEMS),
  })
  .strict()
  .meta({ id: 'FolderIntakePreviewRequest' });
export type FolderIntakePreviewRequest = z.infer<typeof FolderIntakePreviewRequest>;

/** Why one declared file can or cannot be sent. */
export const FolderIntakeCheck = z.enum(['ok', 'collision', 'too_large', 'invalid_name']);

export const FolderIntakePreview = z
  .object({
    projectId: Uuid,
    rootHandle: Uuid,
    label: z.string(),
    installationOnline: z.boolean(),
    /** The installation's worker accepts intake (`intake-v1`). */
    intakeSupported: z.boolean(),
    /** The deployment has an approved private path for the bytes. */
    delivery: Delivery,
    /** A Save to project folder can be staged now (stage grant, `batch-ops-v2`, write-back). */
    saveAvailable: z.boolean(),
    acceptable: z.boolean(),
    totalBytes: z.number().int().min(0),
    limits: z
      .object({
        items: z.number().int(),
        itemBytes: z.number().int(),
        totalBytes: z.number().int(),
        depth: z.number().int(),
      })
      .strict(),
    items: z.array(
      z
        .object({
          name: z.string(),
          sizeBytes: z.number().int().min(0),
          check: FolderIntakeCheck,
          reason: z.string().nullable(),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'FolderIntakePreview' });
export type FolderIntakePreview = z.infer<typeof FolderIntakePreview>;

// ------------------------------------------------------------------ intake state

/**
 * One item's outcome: `pending` (bytes not yet verified on the installation; see `transfer`),
 * `pinned` (verified and kept by the installation), `staged` / `published` (its import operation
 * of the save batch), `changed` (the pinned copy no longer matches), `refused`, `expired`
 * (never pinned before the intake expired) or `unknown` (the installation took the bytes but never
 * answered).
 */
export const FolderIntakeItemState = z.enum([
  'pending',
  'pinned',
  'staged',
  'published',
  'changed',
  'refused',
  'expired',
  'unknown',
]);
export type FolderIntakeItemState = z.infer<typeof FolderIntakeItemState>;

export const FolderIntakeTransferStatus = z.enum([
  'queued',
  'leased',
  'completed',
  'failed',
  'expired',
  'cancelled',
]);

export const FolderIntakeTransferOutcome = z.enum([
  'pinned',
  'delivered',
  'refused',
  'changed',
  'missing',
  'unavailable',
  'unsupported',
  'revoked',
  'expired',
  'unknown',
]);

export const FolderIntakeTransfer = z
  .object({
    id: Uuid,
    intakeId: Uuid,
    itemId: Uuid,
    direction: FolderIntakeDirection,
    status: FolderIntakeTransferStatus,
    outcome: FolderIntakeTransferOutcome.nullable(),
    reason: z.string().nullable(),
    attempts: z.number().int().min(0),
    createdAt: Timestamp,
    expiresAt: Timestamp,
    finishedAt: Timestamp.nullable(),
    /** Download only: the bytes wait in the private relay for the asker (5 minutes). */
    contentReady: z.boolean(),
  })
  .strict()
  .meta({ id: 'FolderIntakeTransfer' });
export type FolderIntakeTransfer = z.infer<typeof FolderIntakeTransfer>;

export const FolderIntakeItem = z
  .object({
    id: Uuid,
    ordinal: z.number().int().min(1),
    name: z.string(),
    observedType: z.string(),
    expectedBytes: z.number().int().min(0),
    expectedDigest: Digest,
    receivedBytes: z.number().int().min(0).nullable(),
    receivedDigest: Digest.nullable(),
    state: FolderIntakeItemState,
    reason: z.string().nullable(),
    pinnedAt: Timestamp.nullable(),
    /** What became of the bytes: kept as the installation's pin, or discarded. */
    cleanup: z.enum(['kept', 'discarded']).nullable(),
    batchId: Uuid.nullable(),
    operationId: Uuid.nullable(),
    upload: FolderIntakeTransfer.nullable(),
  })
  .strict();
export type FolderIntakeItem = z.infer<typeof FolderIntakeItem>;

export const FolderIntake = z
  .object({
    id: Uuid,
    projectId: Uuid,
    companyId: Uuid,
    /** Null once the root is no longer visible to the caller (its grant was revoked). */
    rootHandle: Uuid.nullable(),
    label: z.string().nullable(),
    rootGeneration: z.number().int(),
    installationId: Uuid,
    installationOnline: z.boolean(),
    intent: FolderIntakeIntent,
    destination: z.string().nullable(),
    createdBy: Uuid,
    createdAt: Timestamp,
    expiresAt: Timestamp,
    /** The grant, root and installation are still the ones the intake was declared under. */
    rootCurrent: z.boolean(),
    delivery: Delivery,
    saveBatchId: Uuid.nullable(),
    uploadPermitted: z.boolean(),
    items: z.array(FolderIntakeItem),
    summary: z
      .object({
        total: z.number().int(),
        pinned: z.number().int(),
        pending: z.number().int(),
        failed: z.number().int(),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'FolderIntake' });
export type FolderIntake = z.infer<typeof FolderIntake>;

export const FolderIntakeEmpty = z.object({}).strict().meta({ id: 'FolderIntakeEmpty' });

// ------------------------------------------------------------------ saving and copying

/** Stage the pinned items as `import` operations of a separate reviewed batch on the same root. */
export const FolderIntakeSave = z
  .object({
    title: Title,
    destination: FolderIntakeDirectory,
    /** Defaults to every pinned item. */
    items: z.array(Uuid).min(1).max(FOLDER_INTAKE_ITEMS).optional(),
  })
  .strict()
  .meta({ id: 'FolderIntakeSave' });
export type FolderIntakeSave = z.infer<typeof FolderIntakeSave>;

const RootPath = z.object({ rootHandle: Uuid, path: FileBatchPath }).strict();

/** Copy one file within a root or between two roots of the same installation (reviewed batch on
 * the destination root; the source is never removed by it). */
export const FolderTransferCreate = z
  .object({ title: Title, kind: z.literal('copy'), source: RootPath, destination: RootPath })
  .strict()
  .meta({ id: 'FolderTransferCreate' });
export type FolderTransferCreate = z.infer<typeof FolderTransferCreate>;

export const FolderBatchStaged = z
  .object({ batchId: Uuid, intakeId: Uuid.nullable() })
  .strict()
  .meta({ id: 'FolderBatchStaged' });
export type FolderBatchStaged = z.infer<typeof FolderBatchStaged>;

// ------------------------------------------------------------------ multi-root explorer

export const FolderExplorerRoot = z
  .object({
    rootHandle: Uuid,
    label: z.string(),
    generation: z.number().int(),
    state: z.enum(['active', 'replaced', 'installation_revoked', 'revoked']),
    installationId: Uuid,
    online: z.boolean(),
    grantVersion: z.number().int(),
    intakeSupported: z.boolean(),
    batchOpsSupported: z.boolean(),
    stagePermitted: z.boolean(),
    /** When this root was last listed (search covers listed folders only). */
    listedAt: Timestamp.nullable(),
    listings: z.number().int().min(0),
  })
  .strict();
export type FolderExplorerRoot = z.infer<typeof FolderExplorerRoot>;

export const FolderExplorerMatch = z
  .object({
    rootHandle: Uuid,
    label: z.string(),
    manifestId: Uuid,
    entryId: Uuid,
    directory: z.string(),
    name: z.string(),
    path: z.string(),
    kind: z.enum(['file', 'directory']),
    sizeBytes: z.number().int().min(0).nullable(),
  })
  .strict();
export type FolderExplorerMatch = z.infer<typeof FolderExplorerMatch>;

export const FolderExplorer = z
  .object({
    projectId: Uuid,
    roots: z.array(FolderExplorerRoot),
    /** Binds a search cursor to the set of roots the caller may see now. */
    rootsDigest: Digest,
    delivery: Delivery,
    writePermitted: z.boolean(),
    query: z.string().nullable(),
    matches: z.array(FolderExplorerMatch).max(FOLDER_EXPLORER_PAGE),
    nextCursor: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'FolderExplorer' });
export type FolderExplorer = z.infer<typeof FolderExplorer>;

export const FolderExplorerQuery = z
  .object({
    q: z
      .string()
      .min(1)
      .max(100)
      .refine((s) => !/\p{Cc}/u.test(s))
      .optional(),
    cursor: z.string().max(200).optional(),
  })
  .strict();
