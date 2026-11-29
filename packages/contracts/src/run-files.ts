import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { RunEventPlace } from './runtime.js';

/** ADR-0152: `?upTo=` folds the writes recorded at or before that sequence (default: all). */
export const RunFilesQuery = z
  .object({ upTo: z.coerce.number().int().min(0).max(2_147_483_647).optional() })
  .strict()
  .meta({ id: 'RunFilesQuery' });

/** Most paths the files view returns, and most versions per path. */
export const RUN_FILES_MAX = 500;
export const RUN_FILE_VERSIONS_MAX = 50;

/**
 * One committed write of a path: a successful `workspace_write` or `workspace_edit`. `artifactId`
 * is set only when the stored artifact belongs to this run and holds exactly the recorded digest
 * (`available`); otherwise the version stays listed as `missing` (no artifact of this run), or
 * `mismatch` (its stored content differs from the digest) and cannot be opened.
 */
export const RunFileVersion = z
  .object({
    seq: z.number().int().min(0),
    place: RunEventPlace,
    tool: z.enum(['workspace_write', 'workspace_edit']),
    recordedAt: Timestamp,
    sha256: z.string().nullable(),
    status: z.enum(['available', 'missing', 'mismatch']),
    artifactId: Uuid.nullable(),
    /** Bytes of the stored content (available), else what the event recorded, else null. */
    bytes: z.number().int().nonnegative().nullable(),
    /**
     * A pre-publication test report whose recorded workspace revision is exactly the state that
     * held this version (recomputed from the verified writes before it); null otherwise.
     */
    tested: z
      .object({ seq: z.number().int(), place: RunEventPlace, outcome: z.string().nullable() })
      .strict()
      .nullable(),
    /** A pull request opened from a recorded revision that held this version; null otherwise. */
    published: z
      .object({
        seq: z.number().int(),
        place: RunEventPlace,
        number: z.number().int().nullable(),
        url: z.string().nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'RunFileVersion' });

export const RunFileWritten = z
  .object({
    path: z.string(),
    /** Committed writes of the path up to the bound, the latest included. */
    versionCount: z.number().int().positive(),
    latest: RunFileVersion,
    /** Earlier versions, newest first (at most RUN_FILE_VERSIONS_MAX - 1). */
    earlier: z.array(RunFileVersion),
  })
  .strict()
  .meta({ id: 'RunFileWritten' });

/**
 * ADR-0152: the files a run wrote, one row per path, folded as of `upTo` (the sequence bound
 * applied: the request's, else the run's last recorded event). Derived from the run's recorded
 * events and its own artifacts only; reading it calls no worker, provider or GitHub.
 */
export const RunFilesWritten = z
  .object({
    upTo: z.number().int().min(0).nullable(),
    pageSize: z.number().int().positive(),
    files: z.array(RunFileWritten),
    /** More paths were written than RUN_FILES_MAX. */
    truncated: z.boolean(),
  })
  .strict()
  .meta({ id: 'RunFilesWritten' });
