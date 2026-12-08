import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * Cowork 22b (ADR-0233): a derivative of the exact reviewed source, reached only through the
 * criterion it was cited for, and the source-revision identity successor edits (22c) build on.
 *
 * Every request names a criterion selection exactly as `CriterionEvidenceQuery` does (22a): one of
 * `taskVersion` (live, a proposed citation) or `transitionId` (a receipt), the criterion
 * `position` and exact `criterion` text, and the `evidenceId`. The API resolves and reauthorizes
 * that selection on every request — render, status, manifest and each page — so there is no
 * lookup by digest alone, and losing access between the manifest and a page read stops the read.
 */

const Sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** The selection a derivative is requested and read under (query string). */
export const ArtifactDerivativeQuery = z
  .object({
    position: z.coerce.number().int().min(0).max(99),
    criterion: z.string().min(1).max(2000),
    taskVersion: z.coerce.number().int().min(1).max(2_147_483_647).optional(),
    transitionId: Uuid.optional(),
    evidenceId: Uuid.optional(),
  })
  .strict()
  .refine((q) => (q.taskVersion === undefined) !== (q.transitionId === undefined), {
    message: 'Give exactly one of taskVersion or transitionId.',
    path: ['taskVersion'],
  })
  .refine((q) => q.transitionId !== undefined || q.evidenceId !== undefined, {
    message: 'A live selection names the evidence.',
    path: ['evidenceId'],
  })
  .meta({ id: 'ArtifactDerivativeQuery' });

/** A page read: the selection plus the page digest the manifest showed. */
export const ArtifactDerivativePageQuery = z
  .object({
    position: z.coerce.number().int().min(0).max(99),
    criterion: z.string().min(1).max(2000),
    taskVersion: z.coerce.number().int().min(1).max(2_147_483_647).optional(),
    transitionId: Uuid.optional(),
    evidenceId: Uuid,
    sha256: Sha256,
  })
  .strict()
  .refine((q) => (q.taskVersion === undefined) !== (q.transitionId === undefined), {
    message: 'Give exactly one of taskVersion or transitionId.',
    path: ['taskVersion'],
  })
  .meta({ id: 'ArtifactDerivativePageQuery' });

/**
 * ADR-0233 source-revision identity (frozen for 22c). One immutable set of bytes a reviewer saw:
 * an `artifact`, or the one `run_file` write (run, event `seq`, `path`) that artifact holds.
 * `sha256` is the digest the evidence recorded, which the stored bytes were verified against;
 * `mime` is the type observed when they were read. It is only ever issued by the API after the
 * criterion context below was authorized; it grants nothing on its own.
 */
export const ArtifactSourceRevision = z
  .object({
    kind: z.enum(['artifact', 'run_file']),
    artifactId: Uuid,
    runId: Uuid.nullable(),
    seq: z.number().int().nonnegative().nullable(),
    path: z.string().min(1).max(1024).nullable(),
    sha256: Sha256,
    mime: z.string().min(1).max(200),
  })
  .strict()
  .refine(
    (s) =>
      s.kind === 'run_file'
        ? s.runId !== null && s.seq !== null && s.path !== null
        : s.seq === null && s.path === null,
    { message: 'A run-file revision names its run, sequence and path; an artifact names neither.' },
  )
  .meta({ id: 'ArtifactSourceRevision' });

/** The criterion and evidence a source revision was authorized under (kept beside it). */
export const CriterionSourceContext = z
  .object({
    taskId: Uuid,
    taskVersion: z.number().int().positive(),
    currentTaskVersion: z.number().int().positive(),
    citation: z.enum(['proposed', 'recorded']),
    transitionId: Uuid.nullable(),
    position: z.number().int().nonnegative(),
    criterion: z.string(),
    evidenceId: Uuid.nullable(),
  })
  .strict()
  .meta({ id: 'CriterionSourceContext' });

/** Formats the inert profile renders; each passed its own containment and reading checks. */
export const DERIVATIVE_FORMATS_AVAILABLE = [
  'text',
  'markdown',
  'code',
  'diff',
  'csv',
  'html',
  'png',
] as const;
/** Formats that need a converter in a qualified isolated worker: refused as `not_qualified`. */
export const DERIVATIVE_FORMATS_NOT_QUALIFIED = [
  'pdf',
  'doc',
  'docx',
  'odt',
  'xls',
  'xlsx',
  'ods',
  'ppt',
  'pptx',
  'odp',
  'svg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'ico',
  'tiff',
  'avif',
] as const;

/**
 * - `available`: pages were rendered and verified.
 * - `not_requested`: no derivative of this source exists yet (POST to render one).
 * - `rendering`: queued or leased by an isolated worker.
 * - `none_recorded`: the receipt recorded no evidence for this criterion.
 * - `missing`: the evidence names no stored bytes.
 * - `stale`: the task moved past the version the selection addressed.
 * - `mismatched`: the bytes do not hash to the digest the evidence recorded.
 * - `denied`: the caller may no longer read the artifact or run (or a restricted export).
 * - `unsupported`: a format no qualified renderer handles, bounds exceeded, or a link outside the
 *   platform (nothing remote is fetched).
 * - `corrupted`: the bytes are damaged or contradict their declared type or name.
 * - `expired`: an unpinned derivative unused for 30 days was disposed; render it again.
 * - `unavailable`: the renderer build was retired, or the job failed or lost its worker.
 */
export const DERIVATIVE_STATES = [
  'available',
  'not_requested',
  'rendering',
  'none_recorded',
  'missing',
  'stale',
  'mismatched',
  'denied',
  'unsupported',
  'corrupted',
  'expired',
  'unavailable',
] as const;
export const DERIVATIVE_REASONS = [
  'not_qualified',
  'type_mismatch',
  'invalid_encoding',
  'invalid_image',
  'invalid_table',
  'exceeds_limits',
  'external_source',
  'access_lost',
  'renderer_retired',
  'worker_lost',
  'render_failed',
] as const;
export const DERIVATIVE_FIDELITY_LOSS = [
  'markup_removed',
  'scripts_removed',
  'external_references_dropped',
  'shown_as_source',
] as const;

export const ArtifactDerivativePageSummary = z
  .object({
    page: z.number().int().min(0).max(199),
    kind: z.enum(['text', 'table', 'image']),
    mime: z.enum(['text/plain; charset=utf-8', 'application/json', 'image/png']),
    /** Digest of the stored output bytes of this page; page reads are bound to it. */
    sha256: Sha256,
    bytes: z.number().int().positive(),
    width: z.number().int().positive().nullable(),
    height: z.number().int().positive().nullable(),
    truncated: z.boolean(),
  })
  .strict()
  .meta({ id: 'ArtifactDerivativePageSummary' });

export const ArtifactDerivative = z
  .object({
    state: z.enum(DERIVATIVE_STATES),
    reason: z.enum(DERIVATIVE_REASONS).nullable(),
    context: CriterionSourceContext,
    source: ArtifactSourceRevision.nullable(),
    derivativeId: Uuid.nullable(),
    renderer: z.object({ build: z.string(), profile: z.string() }).strict().nullable(),
    format: z.string().nullable(),
    jobState: z.enum(['queued', 'leased', 'completed', 'failed']).nullable(),
    /**
     * Digest of the manifest: SHA-256 over one line per page, `"<page>:<kind>:<sha256>\n"`.
     * Traces displayed bytes to the renderer build and the source digest.
     */
    outputSha256: Sha256.nullable(),
    pages: z.array(ArtifactDerivativePageSummary).max(200),
    /** Content beyond the page, row or column bounds was not rendered. */
    truncated: z.boolean(),
    fidelityLoss: z.array(z.enum(DERIVATIVE_FIDELITY_LOSS)),
    /** Reached through a receipt citation: follows the receipt's retention, never expires. */
    pinned: z.boolean(),
    createdAt: Timestamp.nullable(),
    completedAt: Timestamp.nullable(),
    /** Unpinned: disposed after this time unless used again. */
    expiresAt: Timestamp.nullable(),
    availableFormats: z.array(z.enum(DERIVATIVE_FORMATS_AVAILABLE)),
  })
  .strict()
  .meta({ id: 'ArtifactDerivative' });

/** Most cells per table page and characters per cell (the inert profile's bounds). */
export const DERIVATIVE_TABLE_COLUMNS_MAX = 200;
export const DERIVATIVE_CELL_CHARS_MAX = 4_000;

export const ArtifactDerivativeTable = z
  .object({
    columns: z.number().int().min(0).max(DERIVATIVE_TABLE_COLUMNS_MAX),
    rows: z
      .array(z.array(z.string().max(DERIVATIVE_CELL_CHARS_MAX)).max(DERIVATIVE_TABLE_COLUMNS_MAX))
      .max(500),
  })
  .strict()
  .meta({ id: 'ArtifactDerivativeTable' });

/** One page: inert text, a table of strings, or the dimensions of a validated PNG. */
export const ArtifactDerivativePage = z
  .object({
    derivativeId: Uuid,
    page: z.number().int().min(0).max(199),
    kind: z.enum(['text', 'table', 'image']),
    mime: z.enum(['text/plain; charset=utf-8', 'application/json', 'image/png']),
    sha256: Sha256,
    truncated: z.boolean(),
    text: z.string().max(65_536).nullable(),
    table: ArtifactDerivativeTable.nullable(),
    image: z
      .object({ width: z.number().int().positive(), height: z.number().int().positive() })
      .strict()
      .nullable(),
  })
  .strict()
  .refine(
    (p) =>
      (p.kind === 'text') === (p.text !== null) &&
      (p.kind === 'table') === (p.table !== null) &&
      (p.kind === 'image') === (p.image !== null),
    { message: 'Exactly the payload of the page kind is present.' },
  )
  .meta({ id: 'ArtifactDerivativePage' });
