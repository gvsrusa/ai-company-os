import { z } from 'zod';
import { RUN_OUTCOMES, RUN_STATES } from '@aicos/domain';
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
 * ADR-0164: a successful `workspace_delete` is a version too (`deleted`: no content, `sha256` and
 * `bytes` null), with `previous`, the revision of the file it deleted.
 */
export const RunFileVersion = z
  .object({
    seq: z.number().int().min(0),
    place: RunEventPlace,
    tool: z.enum(['workspace_write', 'workspace_edit', 'workspace_delete']),
    recordedAt: Timestamp,
    sha256: z.string().nullable(),
    status: z.enum(['available', 'missing', 'mismatch', 'deleted']),
    /** ADR-0164 (a deletion only): the revision of the file it deleted. */
    previous: z.string().nullable().optional(),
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

// ------------------------------------------------------------ compare two writes (ADR-0157)
const Seq = z.coerce.number().int().min(0).max(2_147_483_647);

/**
 * ADR-0157: compare the committed write of `path` recorded at `seq` with the path's previous
 * committed write, both resolved within the run as of `upTo` (default: the run's last event).
 */
export const RunFileCompareQuery = z
  .object({ path: z.string().min(1).max(4096), seq: Seq, upTo: Seq.optional() })
  .strict()
  .meta({ id: 'RunFileCompareQuery' });

/** Most bytes of each side that are diffed; a larger side is not compared. */
export const RUN_FILE_DIFF_SIDE_BYTES_MAX = 262_144;
/** Most diff lines returned (context included), and most characters shown of one line. */
export const RUN_FILE_DIFF_LINES_MAX = 400;
export const RUN_FILE_DIFF_LINE_CHARS_MAX = 500;

/**
 * One diff line: unchanged context, or removed from / added in the newer write. Line numbers are
 * 1-based in the older and newer content. `clipped`: the text was cut at
 * RUN_FILE_DIFF_LINE_CHARS_MAX characters. `noNewline`: the content ends on this line without a
 * line break. Text is untrusted file content, shown as text only.
 */
export const RunFileDiffLine = z
  .object({
    op: z.enum(['context', 'add', 'remove']),
    oldLine: z.number().int().positive().nullable(),
    newLine: z.number().int().positive().nullable(),
    text: z.string(),
    clipped: z.boolean(),
    noNewline: z.boolean(),
  })
  .strict()
  .meta({ id: 'RunFileDiffLine' });

export const RunFileDiffHunk = z
  .object({
    oldStart: z.number().int().nonnegative(),
    oldLines: z.number().int().nonnegative(),
    newStart: z.number().int().nonnegative(),
    newLines: z.number().int().nonnegative(),
    lines: z.array(RunFileDiffLine),
  })
  .strict()
  .meta({ id: 'RunFileDiffHunk' });

/**
 * A bounded line diff. `added` and `removed` count every changed line; `truncated`: more diff
 * lines exist than RUN_FILE_DIFF_LINES_MAX (the hunks stop there). `minimal`: false when the
 * change was too large to align within the work bound, so the changed region is shown as removed
 * then added in full.
 */
export const RunFileDiff = z
  .object({
    added: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
    hunks: z.array(RunFileDiffHunk),
    truncated: z.boolean(),
    minimal: z.boolean(),
  })
  .strict()
  .meta({ id: 'RunFileDiff' });

/**
 * ADR-0157: two recorded versions of one file. `current` is the write asked for; `previous` the
 * path's committed write before it (null: `first_write`). Each carries its event place and the
 * verification and publication it held, as in Files written. `compared` only when both sides are
 * this run's own artifacts whose bytes hash to the recorded digests and are text within
 * RUN_FILE_DIFF_SIDE_BYTES_MAX; otherwise `unavailable` with the reason (`missing` or `mismatch`
 * for either side, `not_text`, `too_large`). `identical`: the two recorded digests are equal.
 * Reading it calls no worker, provider or GitHub.
 */
export const RunFileComparison = z
  .object({
    path: z.string(),
    upTo: z.number().int().min(0),
    pageSize: z.number().int().positive(),
    state: z.enum(['compared', 'first_write', 'unavailable']),
    /** ADR-0164: `deleted` when either side is a deletion (no content to diff). */
    unavailable: z.enum(['missing', 'mismatch', 'not_text', 'too_large', 'deleted']).nullable(),
    current: RunFileVersion,
    previous: RunFileVersion.nullable(),
    /** Position of `current` among the path's writes (1 = first), and how many there are. */
    version: z.number().int().positive(),
    versionCount: z.number().int().positive(),
    identical: z.boolean().nullable(),
    diff: RunFileDiff.nullable(),
  })
  .strict()
  .meta({ id: 'RunFileComparison' });

// ---------------------------------------------------------- find a written path (ADR-0157)
export const FILE_WRITE_SEARCH_LIMIT_MAX = 25;

/**
 * ADR-0157: the Files written finder: runs that committed a write of a path matching `q`
 * literally (exact path → exact basename → path suffix; case-sensitive, LIKE metacharacters
 * literal), across the tenant or kept to one project or one repository (404 when not visible).
 * Only recorded write paths are searched. The keyset cursor is bound to tenant, reader, text and
 * scope.
 *
 * ADR-0173: a successful `workspace_delete` is an operation too. Each run and path is folded by
 * event sequence to its latest successful operation before `last` is applied: `written` keeps
 * paths the run left present (its latest operation a write or an edit; a delete then a recreate
 * is present), `deleted` keeps paths the run left absent (a write then a delete is absent). A
 * refused operation is not an operation. `last` is part of the cursor scope.
 */
export const FILE_SEARCH_LAST = ['written', 'deleted'] as const;
export const FileWriteSearchQuery = z
  .object({
    q: z.string().trim().min(2).max(1024),
    projectId: Uuid.optional(),
    repositoryId: Uuid.optional(),
    last: z.enum(FILE_SEARCH_LAST).optional(),
    cursor: z.string().min(1).max(1024).optional(),
    limit: z.coerce.number().int().min(1).max(FILE_WRITE_SEARCH_LIMIT_MAX).default(20),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.projectId !== undefined && v.repositoryId !== undefined)
      ctx.addIssue({
        code: 'custom',
        path: ['repositoryId'],
        message: 'give a project or a repository, not both',
      });
  })
  .meta({ id: 'FileWriteSearchQuery' });
export type FileWriteSearchQuery = z.infer<typeof FileWriteSearchQuery>;

/**
 * One run and one path it wrote: how the path matched, the run's task, project, company and
 * repository (the one the run was queued on, else its task's), its recorded state and outcome,
 * and the latest committed write of the path with its inspector place. `writes` counts the run's
 * committed writes of the path.
 *
 * ADR-0173: `latest` is the run's latest successful operation on the path (a write, an edit or a
 * delete) and `deletes` counts its successful deletes of it; `writes` is 0 for a path the run only
 * deleted. `present` says whether the run left the path present (`latest` not a delete).
 */
export const FileWriteSearchResult = z
  .object({
    runId: Uuid,
    path: z.string(),
    match: z.enum(['path', 'basename', 'suffix']),
    taskId: Uuid,
    taskTitle: z.string(),
    projectId: Uuid,
    projectName: z.string(),
    companyId: Uuid,
    companyName: z.string(),
    repository: z.object({ id: Uuid, name: z.string() }).strict().nullable(),
    state: z.enum(RUN_STATES),
    outcome: z.enum(RUN_OUTCOMES).nullable(),
    writes: z.number().int().min(0),
    deletes: z.number().int().min(0),
    present: z.boolean(),
    latest: z
      .object({
        seq: z.number().int().min(0),
        tool: z.enum(['workspace_write', 'workspace_edit', 'workspace_delete']),
        recordedAt: Timestamp,
        place: RunEventPlace,
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'FileWriteSearchResult' });
export type FileWriteSearchResult = z.infer<typeof FileWriteSearchResult>;

export const FileWriteSearchPage = z
  .object({ items: z.array(FileWriteSearchResult), nextCursor: z.string().nullable() })
  .strict()
  .meta({ id: 'FileWriteSearchPage' });
export type FileWriteSearchPage = z.infer<typeof FileWriteSearchPage>;
