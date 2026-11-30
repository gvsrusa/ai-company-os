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
import type {
  PoolPrepareInput,
  PoolPublishInput,
  PoolRepo,
  PoolWorkspaceToolInput,
} from './pool-contract.js';
import { publicationBranch } from './publication.js';
import { readPath } from './read-window.js';
import { compactManifest, finalFiles, opSha, type FileOp } from './working-copy.js';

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
  /** ADR-0164: a deletion's content is null. */
  files: FileOp[];
  taskTitle: string;
  testProfile: PoolPublishInput['testProfile'];
  repair: boolean;
  /** ADR-0169: the run publishes only if the final tests pass (pinned at start). */
  onlyIfGreen?: boolean;
  /** ADR-0179: the run must leave a net repository change (pinned at start). */
  requireChange?: boolean;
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
    ...(a.onlyIfGreen ? { onlyIfGreen: true as const } : {}),
    ...(a.requireChange ? { requireChange: true as const } : {}),
  };
}

/** ADR-0169: the run's pinned choice to publish only if the final tests pass. */
export async function onlyIfGreenOf(trx: Transaction<DB>, env: WorkEnvelope): Promise<boolean> {
  const r = await trx
    .selectFrom('agent_runs')
    .select('publish_only_if_green')
    .where('id', '=', env.runId)
    .executeTakeFirst();
  return r?.publish_only_if_green === true;
}

/** ADR-0179: the run's pinned choice that it must leave a net repository change. */
export async function requireChangeOf(trx: Transaction<DB>, env: WorkEnvelope): Promise<boolean> {
  const r = await trx
    .selectFrom('agent_runs')
    .select('repository_change_required')
    .where('id', '=', env.runId)
    .executeTakeFirst();
  return r?.repository_change_required === true;
}

/** The prepare job input that rebuilds a lost working copy: the base plus every write in order. */
export const poolRebuild = (
  repo: PoolRepo,
  baseSha: string,
  writes: FileOp[],
): PoolPrepareInput => ({ repo, baseSha, writes, continuation: null });

/**
 * ADR-0159: the recovery part of a compact rebuild: the latest committed content of each changed
 * path (first-write order) and the manifest tying it to the base and the committed state.
 */
export function compactRecovery(baseSha: string, writes: readonly FileOp[]) {
  return {
    files: finalFiles([...writes]),
    manifest: compactManifest(
      baseSha,
      writes.map((w) => ({ path: w.path, sha256: opSha(w.content) })),
    ),
  };
}

/** ADR-0159: the same-worker recovery job input of an operation with a compact rebuild. */
export function poolCompactRecovery(
  delegate: Record<string, unknown>,
  prepared: { baseSha: string; tarballSha256: string },
  writes: readonly FileOp[],
  seq: number,
): PoolWorkspaceToolInput {
  return {
    ...(delegate as unknown as PoolWorkspaceToolInput),
    recovery: {
      baseSha: prepared.baseSha,
      tarballSha256: prepared.tarballSha256,
      ...compactRecovery(prepared.baseSha, writes),
      operation: { seq },
    },
  };
}

/** A committed-state placeholder of the real length, for measuring a job before it exists. */
const STATE_PLACEHOLDER = `sha256:${'0'.repeat(64)}`;
/** The largest tool call sequence number a run records, for measuring (the digits count). */
const SEQ_PLACEHOLDER = 999_999_999;

/**
 * ADR-0159: the serialized size of the compact recovery jobs a private run may need around one
 * workspace change: recovering that change itself (its arguments plus the files before it) and
 * recovering the next operation after it (a test run plus the files after it). The larger one
 * is what the change is measured against.
 */
async function compactRebuildBytes(
  trx: Transaction<DB>,
  env: WorkEnvelope,
  repo: PoolRepo,
  prepared: { baseSha: string; tarballSha256: string },
  before: readonly FileOp[],
  after: readonly FileOp[],
  change: { name: string; arguments: Record<string, unknown>; extra?: Record<string, unknown> },
): Promise<number> {
  const own = poolCompactRecovery(
    {
      repo,
      name: change.name,
      arguments: change.arguments,
      workspaceState: STATE_PLACEHOLDER,
      ...change.extra,
    },
    prepared,
    before,
    SEQ_PLACEHOLDER,
  );
  const next = poolCompactRecovery(
    {
      repo,
      name: 'run_tests',
      arguments: {},
      workspaceState: STATE_PLACEHOLDER,
      testProfile: await runTestProfile(trx, env),
    },
    prepared,
    after,
    SEQ_PLACEHOLDER,
  );
  return Math.max(serializedBytes(own), serializedBytes(next));
}

/**
 * The refusal of a private workspace write, or null when it fits. Called before the write is
 * dispatched to the pool, so a refused write never touches disk or records a success.
 * `testRepair`: the run may still be offered its repair; the measured publication then carries
 * the `repair` flag (the larger of the two payloads it can be sent as).
 */
export async function privateWriteRefusal(
  trx: Transaction<DB>,
  env: WorkEnvelope,
  ctx: {
    repo: PoolRepo;
    taskTitle: string;
    testRepair: boolean;
    /**
     * ADR-0159: the run's copy is rebuilt from the latest content of each changed path (the
     * offer recorded at start); the rebuild is then measured as that compact job.
     */
    compact?: boolean;
    /** ADR-0159: the write's precondition as its job carries it. */
    writeGuard?: Record<string, unknown>;
  },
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
  const p = prepared.payload as unknown as PreparedPublication & { tarballSha256: string };
  const recorded = await recordedWrites(trx, env);
  const writes: FileOp[] = [...recorded, { path: rel, content }];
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
      onlyIfGreen: await onlyIfGreenOf(trx, env),
      requireChange: await requireChangeOf(trx, env),
    }),
  );
  if (publication > limit)
    return `this write would make the run's publication ${publication} bytes, more than the private worker job limit of ${limit} bytes (it carries the latest content of every changed file, JSON-escaped, with paths and metadata); nothing was written. Make the change smaller by ${publication - limit} bytes or more (write less content or fewer files) and try again.`;
  if (writes.length > POOL_PUBLICATION_MAX_PATHS)
    return `this write would be the run's write number ${writes.length}; a private working copy is rebuilt from at most ${POOL_PUBLICATION_MAX_PATHS} recorded writes; nothing was written. Finish with the changes already written.`;
  if (ctx.compact) {
    const rebuilt = await compactRebuildBytes(trx, env, ctx.repo, p, recorded, writes, {
      name: 'workspace_write',
      arguments: args,
      ...(ctx.writeGuard ? { extra: { writeGuard: ctx.writeGuard } } : {}),
    });
    if (rebuilt > limit)
      return `this write would make rebuilding the run's private working copy ${rebuilt} bytes (the latest content of every changed file, JSON-escaped, with the write history's digests and the operation), more than the private worker job limit of ${limit} bytes; nothing was written. Make the change smaller by ${rebuilt - limit} bytes or more and try again.`;
    return null;
  }
  const rebuild = serializedBytes(poolRebuild(ctx.repo, p.baseSha, writes));
  if (rebuild > limit)
    return `this write would make the run's recorded write history ${rebuild} bytes, more than the ${limit}-byte limit for rebuilding the private working copy (every write counts, repeated writes to the same file included); nothing was written. The files already written still fit one publication: finish with them, or make only a write smaller than ${Math.max(0, limit - (rebuild - serializedBytes({ path: rel, content })))} serialized bytes.`;
  return null;
}

/**
 * ADR-0147: the bound of a private workspace_edit, or its refusal. The edited content is not
 * known before the pool reads the file, so the platform measures the run's publication and
 * rebuild with the path's content empty and gives the pool the most serialized bytes (a JSON
 * string, quotes included) the edited content may take in both; the pool refuses an edit over
 * it before writing anything. The path and file counts are checked here, as for a write.
 */
export async function privateEditBound(
  trx: Transaction<DB>,
  env: WorkEnvelope,
  ctx: { repo: PoolRepo; taskTitle: string; testRepair: boolean; compact?: boolean },
  args: Record<string, unknown>,
  limit: number = POOL_JOB_MAX_BYTES,
): Promise<{ maxSerializedBytes: number } | { refusal: string }> {
  let rel: string;
  try {
    rel = readPath(args.path);
  } catch {
    return { maxSerializedBytes: 0 }; // the pool refuses the path with its own message
  }
  const prepared = await trx
    .selectFrom('run_events')
    .select('payload')
    .where('run_id', '=', env.runId)
    .where('type', '=', 'WORKSPACE_PREPARED')
    .executeTakeFirst();
  if (!prepared) return { refusal: 'the working copy is not prepared' };
  const p = prepared.payload as unknown as PreparedPublication & { tarballSha256: string };
  const recorded = await recordedWrites(trx, env);
  const writes: FileOp[] = [...recorded, { path: rel, content: '' }];
  const files = finalFiles(writes);
  if (files.length > POOL_PUBLICATION_MAX_PATHS)
    return {
      refusal: `this edit would make the run change ${files.length} files, more than the ${POOL_PUBLICATION_MAX_PATHS} one private publication carries; nothing was changed. Change fewer files.`,
    };
  if (writes.length > POOL_PUBLICATION_MAX_PATHS)
    return {
      refusal: `this edit would be the run's write number ${writes.length}; a private working copy is rebuilt from at most ${POOL_PUBLICATION_MAX_PATHS} recorded writes; nothing was changed. Finish with the changes already written.`,
    };
  const publication = serializedBytes(
    poolPublication({
      runId: env.runId,
      repo: ctx.repo,
      prepared: p,
      files,
      taskTitle: ctx.taskTitle,
      testProfile: await runTestProfile(trx, env),
      repair: ctx.testRepair && !(await repairRequested(trx, env)),
      onlyIfGreen: await onlyIfGreenOf(trx, env),
      requireChange: await requireChangeOf(trx, env),
    }),
  );
  // ADR-0159: a compact run's rebuild carries each changed path's latest content once (the
  // edited content replaces the empty one measured here, as in the publication).
  const rebuild = ctx.compact
    ? await compactRebuildBytes(trx, env, ctx.repo, p, recorded, writes, {
        name: 'workspace_edit',
        arguments: args,
        extra: { edit: { maxSerializedBytes: limit } },
      })
    : serializedBytes(poolRebuild(ctx.repo, p.baseSha, writes));
  // `""`: the empty content measured above, which the edited content replaces.
  const room = limit - Math.max(publication, rebuild) + 2;
  if (room < 2)
    return {
      refusal: `the run's recorded write history is already ${rebuild} bytes and its publication ${publication} bytes, at the private worker job limit of ${limit} bytes; nothing was changed. Finish with the changes already written.`,
    };
  return { maxSerializedBytes: Math.min(room, limit) };
}

/**
 * ADR-0164: the refusal of a private deletion, or null when it fits. A deletion adds no content,
 * so only the counts can bind: the files one publication carries and the operations one rebuild
 * replays (a deletion is one of them); and, without the compact rebuild, the rebuild job size.
 */
export async function privateDeleteRefusal(
  trx: Transaction<DB>,
  env: WorkEnvelope,
  ctx: { repo: PoolRepo; compact: boolean },
  args: Record<string, unknown>,
  limit: number = POOL_JOB_MAX_BYTES,
): Promise<string | null> {
  let rel: string;
  try {
    rel = readPath(args.path);
  } catch {
    return null; // the pool refuses the path with its own message
  }
  const prepared = await trx
    .selectFrom('run_events')
    .select('payload')
    .where('run_id', '=', env.runId)
    .where('type', '=', 'WORKSPACE_PREPARED')
    .executeTakeFirst();
  if (!prepared) return null;
  const p = prepared.payload as unknown as PreparedPublication;
  const writes: FileOp[] = [...(await recordedWrites(trx, env)), { path: rel, content: null }];
  const files = finalFiles(writes);
  if (files.length > POOL_PUBLICATION_MAX_PATHS)
    return `this deletion would make the run change ${files.length} files, more than the ${POOL_PUBLICATION_MAX_PATHS} one private publication carries; nothing was deleted. Change fewer files.`;
  if (writes.length > POOL_PUBLICATION_MAX_PATHS)
    return `this deletion would be the run's operation number ${writes.length}; a private working copy is rebuilt from at most ${POOL_PUBLICATION_MAX_PATHS} recorded operations; nothing was deleted. Finish with the changes already made.`;
  if (!ctx.compact && serializedBytes(poolRebuild(ctx.repo, p.baseSha, writes)) > limit)
    return `this deletion would make the run's recorded write history more than the ${limit}-byte limit for rebuilding the private working copy; nothing was deleted. Finish with the changes already made.`;
  return null;
}
