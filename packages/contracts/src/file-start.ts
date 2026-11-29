import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * ADR-0161: starting a fresh coding run from the files of an unpublished terminal attempt.
 * Most files and bytes one start may inherit (the run rebuilds its working copy from them).
 */
export const FILE_START_FILES_MAX = 200;
export const FILE_START_BYTES_MAX = 4 * 1024 * 1024;

const Sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const CommitSha = z.string().regex(/^[0-9a-f]{40}$/);

/** Why an attempt's files cannot be started from (each reason in plain words in `message`). */
export const FILE_START_REFUSALS = [
  /** The run has not ended. */
  'not_terminal',
  /** The run opened a pull request: continue from it with Request rework instead. */
  'pull_request',
  /** The run began publishing but no pull request was recorded: what reached GitHub is unknown. */
  'publication_unresolved',
  /** The run never prepared a working copy, so it has no recorded base commit. */
  'no_workspace',
  /** The run continued a reviewed pull request (ADR-0074); its base is that pull request's head. */
  'continuation',
  /** The run wrote no file. */
  'no_files',
  /** The content of a final file is not stored for the run. */
  'artifact_missing',
  /** The stored content of a final file does not match its recorded digest. */
  'digest_mismatch',
  /** More files or bytes than one start may inherit. */
  'too_large',
  /** The task's repository is not the one the attempt worked on. */
  'repository_changed',
] as const;
export type FileStartRefusal = (typeof FILE_START_REFUSALS)[number];

/**
 * One final changed path of the attempt: the last recorded write of it wins. ADR-0164: when that
 * last operation deleted the path, `deleted` is true, `sha256` is the revision it deleted and
 * `bytes` is 0 (the fresh run starts with the path absent).
 */
export const FileStartFile = z
  .object({
    path: z.string(),
    sha256: Sha256,
    bytes: z.number().int().nonnegative(),
    deleted: z.literal(true).optional(),
    /** Recorded writes of the path in the attempt (inherited files count as one). */
    writes: z.number().int().positive(),
    /** The attempt's event that recorded the final version (null: inherited unchanged). */
    lastSeq: z.number().int().nonnegative().nullable(),
  })
  .strict()
  .meta({ id: 'FileStartFile' });

/** The attempt's most recent test result before it ended. */
export const FileStartLastTest = z
  .object({
    seq: z.number().int().nonnegative(),
    /** `run_tests`: the agent ran the tests; `pre_publish`: the final test before publishing. */
    source: z.enum(['run_tests', 'pre_publish']),
    outcome: z.string().nullable(),
    exitCode: z.number().int().nullable(),
    /** True when no file was written after this test (it saw the final files). */
    afterLastWrite: z.boolean(),
    recordedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'FileStartLastTest' });

/**
 * `GET /v1/agent-runs/:runId/file-start`: whether a fresh run can start from this attempt's
 * files (`source`), and, for a run that was itself started that way, what it inherited
 * (`startedFrom`). The manifest, terminal sequence and digest are what a start pins.
 */
export const RunFileStart = z
  .object({
    runId: Uuid,
    taskId: Uuid,
    source: z
      .object({
        eligible: z.boolean(),
        refusal: z
          .object({ code: z.enum(FILE_START_REFUSALS), message: z.string() })
          .strict()
          .nullable(),
        terminal: z
          .object({
            seq: z.number().int().nonnegative(),
            type: z.string(),
            recordedAt: Timestamp,
          })
          .strict()
          .nullable(),
        /** The commit the attempt's working copy was prepared from. */
        baseSha: CommitSha.nullable(),
        repositoryId: Uuid.nullable(),
        files: z.array(FileStartFile),
        totalBytes: z.number().int().nonnegative(),
        /** Digest of the ordered manifest (source run, terminal event, base, path and digest). */
        manifestDigest: Sha256.nullable(),
        lastTest: FileStartLastTest.nullable(),
      })
      .strict(),
    startedFrom: z
      .object({
        sourceRunId: Uuid,
        terminalSeq: z.number().int().nonnegative(),
        terminalType: z.string(),
        baseSha: CommitSha,
        manifestDigest: Sha256,
        createdAt: Timestamp,
        files: z.array(
          z
            .object({
              path: z.string(),
              sha256: Sha256,
              bytes: z.number().int().nonnegative(),
              /** ADR-0164: inherited as a deletion (`sha256`: the revision deleted). */
              deleted: z.literal(true).optional(),
              /** The source attempt's event that recorded this content. */
              sourceSeq: z.number().int().nonnegative(),
              /** Later recorded writes of the path in this run (0: inherited unchanged). */
              editedAfter: z.number().int().nonnegative(),
            })
            .strict(),
        ),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'RunFileStart' });

/** On `POST /v1/tasks/:taskId/runs`: start from these files, exactly as they were shown. */
export const RunStartFromFiles = z
  .object({
    runId: Uuid,
    terminalSeq: z.number().int().nonnegative(),
    manifestDigest: Sha256,
  })
  .strict()
  .meta({ id: 'RunStartFromFiles' });
