import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * ADR-0219 (Cowork 09): private folder roots an enrolled installation registers by opaque
 * handle, read grants of a root to a project, bounded reads (one listing, one file preview or a
 * pinned revision) answered only by that installation, and task pins of the exact revision
 * reviewed. Host paths never reach the platform; preview bytes are relayed to the asker only
 * when the deployment declares an approved private path (`previewDelivery`), never stored.
 */

export const FOLDER_PREVIEW_BYTES = 65536;
export const FOLDER_MANIFEST_ENTRIES = 100;

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const Label = z
  .string()
  .min(1)
  .max(80)
  .refine((s) => s.trim() === s && !/\p{Cc}/u.test(s), 'No control characters or padding');
const RelativeName = z.string().min(1).max(300);
const PreviewDelivery = z.enum(['available', 'unavailable']);

/** The root's state now: replaced by a re-registration, or its installation revoked. */
export const FolderRootState = z.enum(['active', 'replaced', 'installation_revoked']);

// ------------------------------------------------------------------ installation transport

export const FolderRootRegistration = z
  .object({ generation: z.number().int().min(1).max(2147483647), label: Label })
  .strict()
  .meta({ id: 'FolderRootRegistration' });
export type FolderRootRegistration = z.infer<typeof FolderRootRegistration>;

export const FolderRootRegistered = z
  .object({
    rootHandle: Uuid,
    generation: z.number().int(),
    label: z.string(),
    outcome: z.enum(['registered', 'updated', 'unchanged']),
  })
  .strict()
  .meta({ id: 'FolderRootRegistered' });

export const FolderReadLeaseRequest = z
  .object({ waitSeconds: z.number().int().min(0).max(20).optional() })
  .strict()
  .meta({ id: 'FolderReadLeaseRequest' });

export const FolderReadKind = z.enum(['manifest', 'preview', 'pinned']);

export const FolderReadLease = z
  .object({
    readId: Uuid,
    leaseId: Uuid,
    kind: FolderReadKind,
    input: z
      .object({
        readId: Uuid,
        tenantId: Uuid,
        kind: FolderReadKind,
        handle: Uuid,
        generation: z.number().int(),
        /** Relative to the root; '' is the root itself. */
        path: z.string().max(300),
        expectedDigest: Digest.nullable(),
      })
      .strict(),
    attempt: z.number().int().min(1),
    leaseExpiresAt: Timestamp,
  })
  .strict()
  .meta({ id: 'FolderReadLease' });

export const FolderReadRenew = z.object({ leaseId: Uuid }).strict().meta({ id: 'FolderReadRenew' });

export const FolderReadAnswer = z
  .object({
    leaseId: Uuid,
    /**
     * Manifest: `{directory, truncated, entries:[{name, kind, sizeBytes}]}` (≤100 direct
     * children). Preview/pinned: `{digest, sizeBytes, previewBytes, truncated, text}`; `text`
     * is relayed to the asker and never stored.
     */
    result: z.record(z.string(), z.unknown()),
  })
  .strict()
  .meta({ id: 'FolderReadAnswer' });

export const FolderReadFailure = z
  .object({
    leaseId: Uuid,
    outcome: z.enum(['changed', 'unsupported', 'refused', 'missing', 'expired']),
    reason: z.string().min(1).max(300),
  })
  .strict()
  .meta({ id: 'FolderReadFailure' });

// ------------------------------------------------------------------ operators' inventory

export const FolderRootSummary = z
  .object({
    rootHandle: Uuid,
    label: z.string(),
    generation: z.number().int(),
    state: FolderRootState,
    installation: z
      .object({
        id: Uuid,
        poolId: Uuid,
        poolName: z.string(),
        status: z.enum(['active', 'revoked']),
        online: z.boolean(),
        lastSeenAt: Timestamp.nullable(),
      })
      .strict(),
    registeredAt: Timestamp,
    reportedAt: Timestamp,
    replacedAt: Timestamp.nullable(),
    grants: z.array(
      z
        .object({
          projectId: Uuid,
          projectName: z.string(),
          version: z.number().int(),
          active: z.boolean(),
          grantedAt: Timestamp,
          revokedAt: Timestamp.nullable(),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'FolderRootSummary' });
export type FolderRootSummary = z.infer<typeof FolderRootSummary>;

export const FolderRootList = z
  .object({
    companyId: Uuid,
    items: z.array(FolderRootSummary),
    projects: z.array(z.object({ id: Uuid, name: z.string() }).strict()),
    previewDelivery: PreviewDelivery,
  })
  .strict()
  .meta({ id: 'FolderRootList' });
export type FolderRootList = z.infer<typeof FolderRootList>;

// ------------------------------------------------------------------ project grants

export const ProjectFolderGrantUpdate = z
  .object({ access: z.literal('read') })
  .strict()
  .meta({ id: 'ProjectFolderGrantUpdate' });

export const ProjectFolderGrant = z
  .object({
    projectId: Uuid,
    rootHandle: Uuid,
    label: z.string(),
    generation: z.number().int(),
    version: z.number().int().min(1),
    access: z.literal('read'),
    state: z.enum(['active', 'replaced', 'installation_revoked', 'revoked']),
    installationId: Uuid,
    online: z.boolean(),
    lastSeenAt: Timestamp.nullable(),
    grantedAt: Timestamp,
    revokedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'ProjectFolderGrant' });
export type ProjectFolderGrant = z.infer<typeof ProjectFolderGrant>;

export const ProjectFolderGrantList = z
  .object({
    projectId: Uuid,
    items: z.array(ProjectFolderGrant),
    changePermitted: z.boolean(),
    pinPermitted: z.boolean(),
    previewDelivery: PreviewDelivery,
  })
  .strict()
  .meta({ id: 'ProjectFolderGrantList' });
export type ProjectFolderGrantList = z.infer<typeof ProjectFolderGrantList>;

// ------------------------------------------------------------------ reads

export const FolderReadRequest = z
  .discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('manifest'),
        /** A directory entry of an earlier listing; omitted lists the root. */
        manifestId: Uuid.optional(),
        entryId: Uuid.optional(),
      })
      .strict(),
    z.object({ kind: z.literal('preview'), manifestId: Uuid, entryId: Uuid }).strict(),
    z.object({ kind: z.literal('pinned'), pinId: Uuid }).strict(),
  ])
  .meta({ id: 'FolderReadRequest' });
export type FolderReadRequest = z.infer<typeof FolderReadRequest>;

export const FolderManifestEntry = z
  .object({
    id: Uuid,
    name: RelativeName,
    kind: z.enum(['file', 'directory']),
    sizeBytes: z.number().int().min(0).nullable(),
  })
  .strict()
  .meta({ id: 'FolderManifestEntry' });
export type FolderManifestEntry = z.infer<typeof FolderManifestEntry>;

export const FolderReadDisposition = z.enum([
  'pending',
  'offline',
  'ready',
  'truncated',
  'empty',
  'changed',
  'unsupported',
  'refused',
  'missing',
  'expired',
  'revoked',
]);
export type FolderReadDisposition = z.infer<typeof FolderReadDisposition>;

export const FolderReadResult = z
  .object({
    id: Uuid,
    kind: FolderReadKind,
    projectId: Uuid,
    rootHandle: Uuid.nullable(),
    rootGeneration: z.number().int(),
    installationId: Uuid,
    disposition: FolderReadDisposition,
    reason: z.string().nullable(),
    createdAt: Timestamp,
    expiresAt: Timestamp,
    directory: z.string().nullable(),
    manifest: z
      .object({
        id: Uuid,
        digest: Digest,
        generation: z.number().int(),
        directory: z.string(),
        truncated: z.boolean(),
        createdAt: Timestamp,
        entries: z.array(FolderManifestEntry).max(FOLDER_MANIFEST_ENTRIES),
      })
      .strict()
      .nullable(),
    preview: z
      .object({
        manifestId: Uuid.nullable(),
        entryId: Uuid.nullable(),
        name: RelativeName,
        sizeBytes: z.number().int().min(0),
        digest: Digest,
        previewBytes: z.number().int().min(0).max(FOLDER_PREVIEW_BYTES),
        truncated: z.boolean(),
        encoding: z.literal('utf-8'),
        /** False once the relay forgot the bytes (5 minutes) or no private path exists. */
        delivered: z.boolean(),
        text: z.string().nullable(),
      })
      .strict()
      .nullable(),
    pinId: Uuid.nullable(),
  })
  .strict()
  .meta({ id: 'FolderReadResult' });
export type FolderReadResult = z.infer<typeof FolderReadResult>;

// ------------------------------------------------------------------ pins

export const TaskFolderPinCreate = z
  .object({ readId: Uuid, entryId: Uuid, digest: Digest })
  .strict()
  .meta({ id: 'TaskFolderPinCreate' });
export type TaskFolderPinCreate = z.infer<typeof TaskFolderPinCreate>;

export const TaskFolderPin = z
  .object({
    id: Uuid,
    taskId: Uuid,
    projectId: Uuid,
    readId: Uuid,
    manifestId: Uuid,
    entryId: Uuid,
    name: RelativeName,
    sizeBytes: z.number().int().min(0),
    digest: Digest,
    rootHandle: Uuid.nullable(),
    label: z.string().nullable(),
    rootGeneration: z.number().int(),
    /** The pin never changes; this is where its source stands now. */
    sourceState: z.enum(['current', 'grant_revoked', 'replaced', 'installation_revoked']),
    pinnedBy: Uuid,
    createdAt: Timestamp,
    retention: z.literal('record_kept_bytes_on_installation'),
  })
  .strict()
  .meta({ id: 'TaskFolderPin' });
export type TaskFolderPin = z.infer<typeof TaskFolderPin>;

export const TaskFolderPinList = z
  .object({ taskId: Uuid, items: z.array(TaskFolderPin), pinPermitted: z.boolean() })
  .strict()
  .meta({ id: 'TaskFolderPinList' });
export type TaskFolderPinList = z.infer<typeof TaskFolderPinList>;
