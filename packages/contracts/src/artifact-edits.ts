import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import {
  ArtifactDerivativeQuery,
  ArtifactSourceRevision,
  CriterionSourceContext,
} from './artifact-derivatives.js';
import { RunFileDiff } from './run-files.js';

/**
 * Cowork 22c (ADR-0233): edit text, code, Markdown and HTML evidence as successor revisions.
 *
 * The source is 22b's `ArtifactSourceRevision`, reached only through the criterion selection it
 * was cited for (the same query as a derivative). It is revision 0 of an edit document and is
 * never changed; each save appends one immutable successor whose parent is the head the save
 * checked (If-Match). An edit document belongs to its editing destination, the task of the
 * criterion, and is keyed by the exact source revision, so two files with the same name from
 * distinct revisions are distinct documents. Source read and destination write are authorized
 * independently on every request. Saving creates no publication, citation or acceptance: a
 * criterion keeps pointing at its recorded evidence until a reviewer separately cites other work.
 */

const Sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** The criterion selection an edit document is opened, read and saved under (query string). */
export const ArtifactEditQuery = ArtifactDerivativeQuery;

export const ARTIFACT_EDIT_KINDS = ['text', 'code', 'markdown', 'html'] as const;
/** Most UTF-8 bytes of a source that can be edited, and of one saved revision. */
export const ARTIFACT_EDIT_CONTENT_BYTES_MAX = 262_144;
/** Most revisions listed in a document's history (newest first; the source is always listed). */
export const ARTIFACT_EDIT_HISTORY_MAX = 100;

/**
 * - `editable`: the caller may read the source and write the destination.
 * - `read_only`: readable, but the caller may not write the destination (e.g. an auditor).
 * - `unsupported`: not editable text (a PNG or other binary, damaged text, or a link outside the
 *   platform; nothing remote is fetched).
 * - `oversized`: larger than ARTIFACT_EDIT_CONTENT_BYTES_MAX; shown nowhere for editing.
 * - `stale`: the task moved past the version the selection addressed; reload it.
 * - `inaccessible`: no evidence recorded, bytes missing or no longer matching their recorded
 *   digest, or the caller may no longer read the source.
 */
export const ARTIFACT_EDIT_STATES = [
  'editable',
  'read_only',
  'unsupported',
  'oversized',
  'stale',
  'inaccessible',
] as const;
export const ARTIFACT_EDIT_REASONS = [
  'destination_read_only',
  'not_text',
  'external_source',
  'none_recorded',
  'missing',
  'mismatched',
  'denied',
] as const;

/** One revision: the source (0) or a saved successor whose parent is the head it checked. */
export const ArtifactEditRevision = z
  .object({
    revision: z.number().int().nonnegative(),
    kind: z.enum(['source', 'successor']),
    /** The revision this one was saved on top of; null for the source. */
    parentRevision: z.number().int().nonnegative().nullable(),
    /** Digest of the parent's bytes; null for the source. */
    baseSha256: Sha256.nullable(),
    sha256: Sha256,
    bytes: z.number().int().nonnegative(),
    /** Who saved it; null for the source. */
    authorId: Uuid.nullable(),
    savedAt: Timestamp.nullable(),
  })
  .strict()
  .refine(
    (r) =>
      r.kind === 'source'
        ? r.revision === 0 && r.parentRevision === null && r.baseSha256 === null && !r.authorId
        : r.revision > 0 &&
          r.parentRevision === r.revision - 1 &&
          r.baseSha256 !== null &&
          r.authorId !== null &&
          r.savedAt !== null,
    { message: 'Revision 0 is the source; every successor names its parent, author and time.' },
  )
  .meta({ id: 'ArtifactEditRevision' });

/** An edit document opened from a criterion's evidence, with its revision history. */
export const ArtifactEditDocument = z
  .object({
    state: z.enum(ARTIFACT_EDIT_STATES),
    reason: z.enum(ARTIFACT_EDIT_REASONS).nullable(),
    context: CriterionSourceContext,
    source: ArtifactSourceRevision.nullable(),
    editableKind: z.enum(ARTIFACT_EDIT_KINDS).nullable(),
    /** The run-file path, or null for an artifact without one. */
    name: z.string().nullable(),
    /** The editing destination: the task of the criterion, in its project. */
    destination: z.object({ taskId: Uuid, projectId: Uuid }).strict().nullable(),
    /** Null until the first successor is saved. */
    documentId: Uuid.nullable(),
    /** The current head (the source itself until a successor is saved). Use it as If-Match. */
    head: ArtifactEditRevision.nullable(),
    /** Newest first; the source (revision 0) is always the last entry. */
    revisions: z.array(ArtifactEditRevision).max(ARTIFACT_EDIT_HISTORY_MAX + 1),
    canSave: z.boolean(),
  })
  .strict()
  .meta({ id: 'ArtifactEditDocument' });

/** The text of one revision, read again and checked against its digest. */
export const ArtifactEditContent = z
  .object({
    documentId: Uuid.nullable(),
    editableKind: z.enum(ARTIFACT_EDIT_KINDS),
    revision: ArtifactEditRevision,
    /** Untrusted file text: shown as editor text, never rendered or executed. */
    text: z.string(),
  })
  .strict()
  .meta({ id: 'ArtifactEditContent' });

/** A comparison of two revisions of one document: `base` → `head` (query). */
export const ArtifactEditCompareQuery = z
  .object({
    position: z.coerce.number().int().min(0).max(99),
    criterion: z.string().min(1).max(2000),
    taskVersion: z.coerce.number().int().min(1).max(2_147_483_647).optional(),
    transitionId: Uuid.optional(),
    evidenceId: Uuid.optional(),
    base: z.coerce.number().int().min(0).max(100_000),
    head: z.coerce.number().int().min(0).max(100_000),
  })
  .strict()
  .refine((q) => (q.taskVersion === undefined) !== (q.transitionId === undefined), {
    message: 'Give exactly one of taskVersion or transitionId.',
    path: ['taskVersion'],
  })
  .meta({ id: 'ArtifactEditCompareQuery' });

export const ArtifactEditComparison = z
  .object({
    base: ArtifactEditRevision,
    head: ArtifactEditRevision,
    identical: z.boolean(),
    diff: RunFileDiff.nullable(),
  })
  .strict()
  .meta({ id: 'ArtifactEditComparison' });

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

/**
 * Save the person's text as the successor of the head named in If-Match (required, `"<revision>"`;
 * `"0"` for the source). An Idempotency-Key is required: a lost reply replays the same revision,
 * the same key with other bytes is refused. `destinationTaskId` must be the task of the criterion
 * (checked, never trusted); `sourceSha256` binds the save to the source revision that was opened.
 */
export const ArtifactEditSave = z
  .object({
    destinationTaskId: Uuid,
    sourceSha256: Sha256,
    content: z
      .string()
      .refine((s) => utf8Bytes(s) <= ARTIFACT_EDIT_CONTENT_BYTES_MAX, {
        message: `At most ${ARTIFACT_EDIT_CONTENT_BYTES_MAX} bytes of UTF-8 text.`,
      })
      .refine((s) => !s.includes('\u0000'), { message: 'Text cannot contain NUL.' }),
  })
  .strict()
  .meta({ id: 'ArtifactEditSave' });

export const ArtifactEditSaved = z
  .object({
    state: z.literal('saved'),
    documentId: Uuid,
    revision: ArtifactEditRevision,
    /** A replay of an earlier save with the same key and bytes (its reply was lost). */
    replayed: z.boolean(),
  })
  .strict()
  .meta({ id: 'ArtifactEditSaved' });

/**
 * 412 `artifact_edit_head_changed`: someone saved since the head the person edited. Nothing was
 * saved. The current head is returned (and as ETag) so the person's draft can be compared with it
 * and saved on top of it only by an explicit decision.
 */
export const ArtifactEditHeadChanged = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.literal(412),
    code: z.literal('artifact_edit_head_changed'),
    detail: z.string(),
    correlationId: Uuid,
    head: ArtifactEditRevision,
    /** Digest of the draft that was not saved; the client keeps the draft itself. */
    draftSha256: Sha256,
  })
  .strict()
  .meta({ id: 'ArtifactEditHeadChanged' });
