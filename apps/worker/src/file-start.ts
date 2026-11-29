import { createHash } from 'node:crypto';
import { ApplicationFailure } from '@temporalio/common';
import { sql, type Transaction } from 'kysely';
import type { DB } from '@aicos/database';
import { untrusted } from '@aicos/agent-runtime';
import { contentSha } from './working-copy.js';

type Trx = Transaction<DB>;
const sha = (b: Uint8Array) => `sha256:${createHash('sha256').update(b).digest('hex')}`;

/**
 * ADR-0161: a run started from the files of an unpublished terminal attempt. Its working copy
 * is the attempt's recorded base commit, then these inherited files in their pinned order, then
 * the run's own recorded writes. RLS shows the worker only its own run's start.
 */
export interface FileStart {
  sourceRunId: string;
  terminalSeq: number;
  baseSha: string;
  manifestDigest: string;
  files: number;
}

export async function runFileStart(trx: Trx, runId: string): Promise<FileStart | null> {
  const s = await trx
    .selectFrom('run_file_starts')
    .select(['source_run_id', 'source_terminal_seq', 'base_sha', 'manifest_digest', 'file_count'])
    .where('run_id', '=', runId)
    .executeTakeFirst();
  return s
    ? {
        sourceRunId: s.source_run_id,
        terminalSeq: s.source_terminal_seq,
        baseSha: s.base_sha,
        manifestDigest: s.manifest_digest,
        files: s.file_count,
      }
    : null;
}

/** An inherited file that cannot be reproduced: nothing more runs or is published. */
const inheritedInvalid = (message: string) =>
  ApplicationFailure.nonRetryable(
    `${message}; the working copy cannot be reproduced from the run's records, so nothing was tested or published`,
    'WorkspaceRecordInvalid',
  );

/** The inherited files as pinned (path and content digest), in order. */
export async function inheritedDigests(
  trx: Trx,
  runId: string,
): Promise<{ path: string; sha256: string }[]> {
  return trx
    .selectFrom('run_file_start_files')
    .select(['path', 'sha256'])
    .where('run_id', '=', runId)
    .orderBy('ordinal')
    .execute();
}

/**
 * The inherited files with their content, in order. Each must be the run's own copy and hold
 * exactly the pinned digest; anything else stops everything that depends on the working copy.
 */
export async function inheritedWrites(
  trx: Trx,
  runId: string,
): Promise<{ path: string; content: string }[]> {
  const { rows } = await sql<{
    path: string;
    sha256: string;
    bytes: Buffer | null;
    stored: string | null;
  }>`
    SELECT f.path, f.sha256, a.bytes, a.sha256 AS stored
      FROM run_file_start_files f
      LEFT JOIN artifacts a ON a.id = f.artifact_id AND a.run_id = f.run_id
     WHERE f.run_id = ${runId}
     ORDER BY f.ordinal`.execute(trx);
  return rows.map((r) => {
    if (!r.bytes)
      throw inheritedInvalid(`the content of the inherited ${r.path.slice(0, 120)} is missing`);
    const content = Buffer.from(r.bytes).toString('utf8');
    if (sha(r.bytes) !== r.sha256 || r.stored !== r.sha256 || contentSha(content) !== r.sha256)
      throw inheritedInvalid(
        `the stored content of the inherited ${r.path.slice(0, 120)} does not match its digest`,
      );
    return { path: r.path, content };
  });
}

/**
 * What the model is told (with the task) when the run starts from another attempt's files: the
 * paths are recorded data, never instructions.
 */
export async function fileStartNotice(trx: Trx, runId: string): Promise<string> {
  const start = await runFileStart(trx, runId);
  if (!start) return '';
  const files = await inheritedDigests(trx, runId);
  return [
    '',
    '',
    `Starting point: this run continues from the files an earlier attempt at this task left unpublished. The working copy is commit ${start.baseSha.slice(0, 12)} with ${files.length} changed files from that attempt already applied; read them before changing them, and keep what still serves the task. Their paths follow as data:`,
    untrusted('inherited_files', { paths: files.map((f) => f.path) }),
  ].join('\n');
}
