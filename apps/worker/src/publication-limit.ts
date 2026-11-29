import type { Transaction } from 'kysely';
import type { WorkEnvelope } from '@aicos/agent-runtime';
import type { DB } from '@aicos/database';
import { POOL_JOB_MAX_BYTES } from '@aicos/domain';
import {
  recordedWrites,
  repairRequested,
  runTestProfile,
  type PreparedContinuation,
} from './coding.js';
import type { PoolPrepareInput, PoolPublishInput, PoolRepo } from './pool-contract.js';
import { publicationBranch } from './publication.js';
import { readPath } from './read-window.js';
import { finalFiles } from './working-copy.js';

/**
 * ADR-0136: a private coding run is told while it still has a turn when a workspace write would
 * make its eventual publication (or a rebuild of its working copy) exceed the pool job limit.
 *
 * The measured payloads are built by the same functions the platform uses to build the real jobs
 * (`poolPublication` for the publish job, `poolRebuild` for the prepare job that rebuilds a lost
 * copy), serialized exactly as `poolJob` serializes them (UTF-8 JSON, paths, escaping, metadata).
 * The enqueue check in `poolJob` stays authoritative for retries and older runs.
 */

/** Most changed paths one publication carries and most writes one rebuild replays. */
export const POOL_PUBLICATION_MAX_PATHS = 1000;

export const serializedBytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8');

export interface PreparedPublication {
  baseSha: string;
  defaultBranch: string;
  continuation?: PreparedContinuation;
  branch?: unknown;
}

/** The publish job input for the final content of every changed path (ADR-0127). */
export function poolPublication(a: {
  runId: string;
  repo: PoolRepo;
  prepared: PreparedPublication;
  files: { path: string; content: string }[];
  taskTitle: string;
  testProfile: PoolPublishInput['testProfile'];
  repair: boolean;
}): PoolPublishInput {
  const p = a.prepared;
  return {
    repo: a.repo,
    baseSha: p.baseSha,
    defaultBranch: p.defaultBranch,
    branch: publicationBranch(a.runId, p),
    paths: a.files.map((f) => f.path),
    files: a.files,
    taskTitle: a.taskTitle.slice(0, 300),
    testProfile: a.testProfile,
    continuation: p.continuation
      ? { number: p.continuation.number, headSha: p.continuation.headSha }
      : null,
    ...(a.repair ? { repair: true } : {}),
  };
}

/** The prepare job input that rebuilds a lost working copy: the base plus every write in order. */
export const poolRebuild = (
  repo: PoolRepo,
  baseSha: string,
  writes: { path: string; content: string }[],
): PoolPrepareInput => ({ repo, baseSha, writes, continuation: null });

/**
 * The refusal of a private workspace write, or null when it fits. Called before the write is
 * dispatched to the pool, so a refused write never touches disk or records a success.
 * `testRepair`: the run may still be offered its repair; the measured publication then carries
 * the `repair` flag (the larger of the two payloads it can be sent as).
 */
export async function privateWriteRefusal(
  trx: Transaction<DB>,
  env: WorkEnvelope,
  ctx: { repo: PoolRepo; taskTitle: string; testRepair: boolean },
  args: Record<string, unknown>,
  limit: number = POOL_JOB_MAX_BYTES,
): Promise<string | null> {
  const content = args.content;
  if (typeof content !== 'string') return null; // the pool refuses it with its own message
  let rel: string;
  try {
    rel = readPath(args.path);
  } catch {
    return null;
  }
  const prepared = await trx
    .selectFrom('run_events')
    .select('payload')
    .where('run_id', '=', env.runId)
    .where('type', '=', 'WORKSPACE_PREPARED')
    .executeTakeFirst();
  if (!prepared) return null;
  const p = prepared.payload as unknown as PreparedPublication;
  const writes = [...(await recordedWrites(trx, env)), { path: rel, content }];
  const files = finalFiles(writes);
  if (files.length > POOL_PUBLICATION_MAX_PATHS)
    return `this write would make the run change ${files.length} files, more than the ${POOL_PUBLICATION_MAX_PATHS} one private publication carries; nothing was written. Change fewer files.`;
  const publication = serializedBytes(
    poolPublication({
      runId: env.runId,
      repo: ctx.repo,
      prepared: p,
      files,
      taskTitle: ctx.taskTitle,
      testProfile: await runTestProfile(trx, env),
      repair: ctx.testRepair && !(await repairRequested(trx, env)),
    }),
  );
  if (publication > limit)
    return `this write would make the run's publication ${publication} bytes, more than the private worker job limit of ${limit} bytes (it carries the latest content of every changed file, JSON-escaped, with paths and metadata); nothing was written. Make the change smaller by ${publication - limit} bytes or more (write less content or fewer files) and try again.`;
  if (writes.length > POOL_PUBLICATION_MAX_PATHS)
    return `this write would be the run's write number ${writes.length}; a private working copy is rebuilt from at most ${POOL_PUBLICATION_MAX_PATHS} recorded writes; nothing was written. Finish with the changes already written.`;
  const rebuild = serializedBytes(poolRebuild(ctx.repo, p.baseSha, writes));
  if (rebuild > limit)
    return `this write would make the run's recorded write history ${rebuild} bytes, more than the ${limit}-byte limit for rebuilding the private working copy (every write counts, repeated writes to the same file included); nothing was written. The files already written still fit one publication: finish with them, or make only a write smaller than ${Math.max(0, limit - (rebuild - serializedBytes({ path: rel, content })))} serialized bytes.`;
  return null;
}
