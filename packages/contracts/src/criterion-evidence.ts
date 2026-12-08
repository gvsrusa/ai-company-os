import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { RunFileComparison } from './run-files.js';

/**
 * Cowork 22a (reuses ADR-0214 review in place): one acceptance criterion and one piece of evidence
 * beside it, with the evidence's bytes resolved through its own recorded source and checked
 * against the digest the evidence recorded. Reading it never records acceptance.
 *
 * Exactly one of `taskVersion` (a live selection: a proposed citation from the task's admissible
 * evidence while reviewing that version) or `transitionId` (a historical assessment: the criterion
 * and evidence an acceptance receipt recorded) addresses the criterion. `position` and the exact
 * `criterion` text are checked against that version or receipt. `evidenceId` is required for a
 * live selection; a historical one may omit it only when the receipt recorded no evidence for the
 * criterion (`none_recorded`).
 */
export const CriterionEvidenceQuery = z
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
  .meta({ id: 'CriterionEvidenceQuery' });

/** The PNG bytes of a projection that reported `png`, bound to the digest it showed. */
export const CriterionEvidencePngQuery = z
  .object({
    position: z.coerce.number().int().min(0).max(99),
    criterion: z.string().min(1).max(2000),
    taskVersion: z.coerce.number().int().min(1).max(2_147_483_647).optional(),
    transitionId: Uuid.optional(),
    evidenceId: Uuid,
    sha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  })
  .strict()
  .refine((q) => (q.taskVersion === undefined) !== (q.transitionId === undefined), {
    message: 'Give exactly one of taskVersion or transitionId.',
    path: ['taskVersion'],
  })
  .meta({ id: 'CriterionEvidencePngQuery' });

/** Most characters of text evidence returned; a longer text is `truncated`. */
export const CRITERION_TEXT_PREVIEW_CHARS_MAX = 65_536;
/** Most bytes of a PNG previewed, and its largest decoded width/height. */
export const CRITERION_PNG_BYTES_MAX = 5_242_880;
export const CRITERION_PNG_SIDE_MAX = 8_192;

/**
 * What the reader can show. `text`, `diff` and `png` carry verified bytes. The others show why
 * nothing is shown:
 * - `none_recorded`: no evidence is recorded for this criterion (historical) or none was chosen.
 * - `missing_bytes`: the evidence names no stored bytes, or they are no longer stored.
 * - `stale_selection`: the task has moved past the version the selection addressed.
 * - `digest_mismatch`: the stored bytes do not hash to the digest the evidence recorded (or the
 *   evidence recorded no digest, so they cannot be verified).
 * - `unsupported_format`: the bytes are not inert text, a run-file write or a valid, bounded PNG
 *   (HTML and other active content are never rendered), or the evidence points outside the
 *   platform (nothing remote is fetched).
 * - `access_lost`: the caller may no longer read the underlying artifact or run.
 */
export const CRITERION_PREVIEW_DISPOSITIONS = [
  'text',
  'diff',
  'png',
  'none_recorded',
  'missing_bytes',
  'stale_selection',
  'digest_mismatch',
  'unsupported_format',
  'access_lost',
] as const;

export const CriterionEvidencePreview = z
  .object({
    disposition: z.enum(CRITERION_PREVIEW_DISPOSITIONS),
    /** The stored media type of the bytes, when they were read. */
    observedMime: z.string().nullable(),
    /** The digest computed from the stored bytes, when they were read. */
    observedSha256: z.string().nullable(),
    bytes: z.number().int().nonnegative().nullable(),
    /** Only part of the text or diff is returned. */
    truncated: z.boolean(),
    /** Untrusted UTF-8 text (`text`), rendered as text only. */
    text: z.string().nullable(),
    /** `diff`: the recorded write against the path's previous write, as of the write itself. */
    comparison: RunFileComparison.nullable(),
    /** `png`: dimensions decoded from the validated bytes. */
    png: z
      .object({ width: z.number().int().positive(), height: z.number().int().positive() })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'CriterionEvidencePreview' });

export const CriterionEvidence = z
  .object({
    taskId: Uuid,
    /** The version the criterion is read from: the selection's, or the receipt's. */
    taskVersion: z.number().int().positive(),
    currentTaskVersion: z.number().int().positive(),
    position: z.number().int().nonnegative(),
    criterion: z.string(),
    /** `proposed`: a live selection, not saved. `recorded`: what an acceptance receipt saved. */
    citation: z.enum(['proposed', 'recorded']),
    transitionId: Uuid.nullable(),
    /** The saved assessment (recorded only); null when the receipt recorded none. */
    assessment: z.enum(['supported', 'unassessed']).nullable(),
    /** Recorded only: the evidence the receipt recorded for this criterion. */
    recordedEvidenceIds: z.array(Uuid).nullable(),
    evidence: z
      .object({
        evidenceId: Uuid,
        evidenceType: z.string(),
        origin: z.string(),
        artifactUri: z.string().nullable(),
        /** The digest the evidence recorded (for recorded citations, as the receipt froze it). */
        expectedSha256: z.string().nullable(),
        observedAt: Timestamp.nullable(),
      })
      .strict()
      .nullable(),
    /** Where the bytes were resolved from: an artifact, or one immutable write of a run file. */
    source: z
      .object({
        kind: z.enum(['artifact', 'run_file', 'external', 'none']),
        artifactId: Uuid.nullable(),
        runId: Uuid.nullable(),
        /** run_file: the run event sequence of the write, and its path. */
        seq: z.number().int().nonnegative().nullable(),
        path: z.string().nullable(),
        /** run_file: a later write of the same path in the run; the reviewed bytes stay pinned. */
        newerSeq: z.number().int().nonnegative().nullable(),
      })
      .strict(),
    preview: CriterionEvidencePreview,
  })
  .strict()
  .meta({ id: 'CriterionEvidence' });
