import { createHash, randomUUID } from 'node:crypto';
import { ApplicationFailure } from '@temporalio/common';
import { sql, type Transaction } from 'kysely';
import {
  GitHubRepositoryService,
  ProviderError,
  redact,
  SecretUnavailable,
  type RepositoryService,
} from '@aicos/integrations';
import { resolveInTx, type WorkerSecrets } from './vault.js';
import type { WorkEnvelope } from '@aicos/agent-runtime';
import type { DB, RunEventType } from '@aicos/database';
import { testProfileOf, type TestProfileSnapshot } from '@aicos/domain';
import { runTestRunner } from './sandbox.js';
import {
  pullRequestText,
  repairableFailure,
  repairMessage,
  testLog,
  testReport,
  withheldReason,
  type PoolSandboxResult,
  type PublicationWithheld,
  type TestReportData,
} from './pool-contract.js';
import { publicationBranch, publishVerified, runBranch, workspaceRevision } from './publication.js';
import { baselineFailure, baselinePayload, runBaselinePin } from './baseline-pin.js';
import { inheritedDigests, inheritedWrites } from './file-start.js';
import { countFiles, readText, workspaceDir, writeText, WorkspacePathError } from './workspace.js';
import { isBoundedRead, readRequest, readWindow, windowEvent } from './read-window.js';
import { searchEvent, searchRequest, searchWorkspace } from './workspace-search.js';
import { childrenEvent, childrenPage, childrenRequest } from './workspace-children.js';
import { editFile, editRequest, fileRevision } from './workspace-edit.js';
import { checkGuardedWrite, writeGuardRequest } from './workspace-write-guard.js';
import { checkDelete, removeFile } from './workspace-delete.js';
import {
  changeMissingAt,
  recordChangeMissing,
  unchangedOutcome,
  type Unchanged,
} from './required-change.js';
import {
  beginDelete,
  beginWrite,
  cacheTarball,
  cachedTarball,
  cleanCopy,
  contentSha,
  finalFiles,
  holdsNetChange,
  listingPage,
  materialize,
  stateOf,
  workingCopyCurrent,
  writtenFiles,
  type DigestOp,
  type FileOp,
} from './working-copy.js';

type Trx = Transaction<DB>;
const sha = (b: Uint8Array | string) => `sha256:${createHash('sha256').update(b).digest('hex')}`;

export interface CodingTarget {
  repositoryId: string;
  owner: string;
  name: string;
  credentialRef: string;
  tenantId: string;
  companyId: string;
  /** The secret store, for a vault: credential (ADR-0047); a null keyring refuses it. */
  secrets: WorkerSecrets;
  /** Repository adapter for a resolved token (tests point it at a local stand-in). */
  repoFor?: ((token: string) => RepositoryService) | undefined;
}

/** Resolves the run's repository; it must be verified against GitHub through an active connection. */
export async function codingTarget(
  trx: Trx,
  repositoryId: string | null,
  run: { authz_ctx: { connectionIds?: string[] } },
  secrets: WorkerSecrets,
  repoFor?: (token: string) => RepositoryService,
): Promise<CodingTarget | null> {
  if (!repositoryId) return null;
  const r = await trx
    .selectFrom('repositories as r')
    .leftJoin('connections as c', 'c.id', 'r.connection_id')
    .select([
      'r.id',
      'r.connection_id',
      'r.owner_name',
      'r.repo_name',
      'r.verification_status',
      'c.credential_ref',
      'c.status as connection_status',
      'r.tenant_id',
      'r.company_id',
    ])
    .where('r.id', '=', repositoryId)
    .executeTakeFirst();
  if (
    !r ||
    r.verification_status !== 'verified' ||
    !r.credential_ref ||
    r.connection_status !== 'active'
  ) {
    throw ApplicationFailure.nonRetryable(
      'the task repository is not verified through an active GitHub connection',
      'RepositoryNotReady',
    );
  }
  // Only the connection recorded in the run's authorization context when it was queued (RUN-010).
  if (!r.connection_id || !(run.authz_ctx.connectionIds ?? []).includes(r.connection_id))
    throw ApplicationFailure.nonRetryable(
      "the repository's connection is not in this run's authorization context",
      'RepositoryNotReady',
    );
  return {
    repositoryId: r.id,
    owner: r.owner_name,
    name: r.repo_name,
    credentialRef: r.credential_ref,
    tenantId: r.tenant_id,
    companyId: r.company_id,
    secrets,
    repoFor,
  };
}

/**
 * The correlation id a run's records carry (NFR-011): the X-Request-Id of the request that queued
 * the run, so audit and outbox events of the run join the request that started it. Runs queued
 * before migration 0027 have none; their records get a fresh id, as before.
 */
export const correlationOf = (run: { correlation_id: string | null }): string =>
  run.correlation_id ?? randomUUID();

export async function repoService(
  trx: Trx,
  target: CodingTarget,
): Promise<{ gh: RepositoryService; token: string }> {
  try {
    const token = await resolveInTx(
      trx,
      target.secrets,
      target.credentialRef,
      target.tenantId,
      target.companyId,
    );
    return {
      gh: target.repoFor ? target.repoFor(token) : new GitHubRepositoryService(token),
      token,
    };
  } catch (e) {
    if (e instanceof SecretUnavailable)
      throw ApplicationFailure.nonRetryable(e.message, 'SecretUnavailable');
    throw e;
  }
}

/**
 * Provider errors: transient ones are retried by Temporal, permanent ones fail the run. A
 * transient one is rethrown as a retryable `ProviderUnavailable` failure: Temporal names a plain
 * error by its class, and `ProviderError` is a non-retryable type of the workflow, so rethrowing
 * it unchanged made a lost acknowledgement fail the run instead of being retried (ADR-0122).
 */
export function providerFailure(e: unknown): never {
  if (e instanceof ProviderError && !e.transient)
    throw ApplicationFailure.nonRetryable(e.message, 'ProviderError');
  if (e instanceof ProviderError)
    throw ApplicationFailure.retryable(e.message, 'ProviderUnavailable');
  throw e;
}

export async function storeArtifact(
  trx: Trx,
  env: WorkEnvelope,
  companyId: string,
  kind: 'test_log' | 'file_content' | 'prototype',
  contentType: 'text/plain; charset=utf-8' | 'text/html; charset=utf-8',
  text: string,
) {
  const bytes = Buffer.from(text, 'utf8');
  const row = await trx
    .insertInto('artifacts')
    .values({
      tenant_id: env.tenantId,
      company_id: companyId,
      kind,
      content_type: contentType,
      sha256: sha(bytes),
      size_bytes: bytes.byteLength,
      bytes,
      run_id: env.runId,
    })
    .returning(['id', 'sha256'])
    .executeTakeFirstOrThrow();
  return row;
}

interface Emit {
  (seq: number, type: RunEventType, payload?: Record<string, unknown>): Promise<void>;
}

/** The test profile the database snapshotted on the run (ADR-0074); default when none. */
export async function runTestProfile(trx: Trx, env: WorkEnvelope): Promise<TestProfileSnapshot> {
  const r = await trx
    .selectFrom('agent_runs')
    .select('test_profile')
    .where('id', '=', env.runId)
    .executeTakeFirst();
  return testProfileOf(r?.test_profile);
}

/** The pull request a rework run continues from, as pinned with its feedback (ADR-0074). */
export interface Continuation {
  pullRequestId: string;
  repositoryId: string;
  number: number;
  headSha: string;
  baseBranch: string;
  /** The original pull request's base commit (the replacement records it as its own base). */
  baseSha: string;
}

export async function runContinuation(trx: Trx, env: WorkEnvelope): Promise<Continuation | null> {
  // RLS shows the worker only the continuation of its run's own feedback transition.
  const c = await trx
    .selectFrom('agent_runs as r')
    .innerJoin('rework_continuations as c', (j) =>
      j
        .onRef('c.tenant_id', '=', 'r.tenant_id')
        .onRef('c.transition_id', '=', 'r.feedback_transition_id'),
    )
    .select([
      'c.pull_request_id',
      'c.repository_id',
      'c.pr_number',
      'c.head_sha',
      'c.base_branch',
      'c.base_sha',
    ])
    .where('r.id', '=', env.runId)
    .executeTakeFirst();
  return c
    ? {
        pullRequestId: c.pull_request_id,
        repositoryId: c.repository_id,
        number: c.pr_number,
        headSha: c.head_sha,
        baseBranch: c.base_branch,
        baseSha: c.base_sha,
      }
    : null;
}

/** A continuation that cannot be used fails the run visibly; it never falls back silently. */
export const continuationRefused = (message: string) =>
  ApplicationFailure.nonRetryable(
    `${message}. Send the task back again to start from the default branch or another pull request.`,
    'ContinuationRefused',
  );

/** A continuation must be of the run's own repository (the task's repository may have moved). */
export function assertContinuationRepository(c: Continuation, target: CodingTarget): void {
  if (c.repositoryId !== target.repositoryId)
    throw continuationRefused(
      `pull request #${c.number} is not in the task's repository ${target.owner}/${target.name}`,
    );
}

/** What WORKSPACE_PREPARED records for a continuing rework. */
export const continuationPayload = (c: Continuation) => ({
  pullRequestId: c.pullRequestId,
  number: c.number,
  headSha: c.headSha,
  baseSha: c.baseSha,
  baseBranch: c.baseBranch,
});
export type PreparedContinuation = ReturnType<typeof continuationPayload>;

/**
 * Downloads the repository into the run workspace (once per run): the default-branch head, or
 * — for a rework that continues a reviewed pull request (ADR-0074) — the pull request's pinned
 * head, only while the provider still shows it open at that head. A crash after this point
 * rebuilds from the recorded start commit, never re-deciding where the work starts.
 */
export async function prepareWorkspace(
  trx: Trx,
  env: WorkEnvelope,
  target: CodingTarget,
  seq: number,
  emit: Emit,
): Promise<{ baseSha: string; defaultBranch: string }> {
  const prior = await trx
    .selectFrom('run_events')
    .select('payload')
    .where('run_id', '=', env.runId)
    .where('type', '=', 'WORKSPACE_PREPARED')
    .executeTakeFirst();
  if (prior) {
    const p = prior.payload as unknown as Prepared & { defaultBranch: string };
    await ensureWorkspace(trx, env, target, p);
    return { baseSha: p.baseSha, defaultBranch: p.defaultBranch };
  }
  const cont = await runContinuation(trx, env);
  if (cont) assertContinuationRepository(cont, target);
  // ADR-0128: a run started from a tested baseline prepares exactly that commit (a continuing
  // rework keeps its reviewed pull request's head).
  const pin = cont ? null : await runBaselinePin(trx, env);
  const { gh } = await repoService(trx, target);
  const repo = await gh.getRepository(target.owner, target.name).catch(providerFailure);
  let start = pin?.sha ?? repo.headSha;
  let base = repo.defaultBranch;
  if (cont) {
    const pr = await gh
      .getPullRequest(target.owner, target.name, cont.number)
      .catch(providerFailure);
    if (pr.state !== 'open')
      throw continuationRefused(
        `pull request #${cont.number} is ${pr.state}; a rework continues only from an open pull request`,
      );
    if (pr.headSha !== cont.headSha)
      throw continuationRefused(
        `pull request #${cont.number} moved from the reviewed head ${cont.headSha.slice(0, 12)} to ${pr.headSha.slice(0, 12)}`,
      );
    start = cont.headSha;
    base = cont.baseBranch;
  }
  const tar = await gh
    .downloadTarball(target.owner, target.name, start)
    .catch(pin ? baselineFailure(pin) : providerFailure);
  // ADR-0127: built in a fresh directory and exposed only once complete.
  const dir = workspaceDir(env.runId);
  await materialize(dir, start, tar, []);
  await cacheTarball(dir, start, tar);
  const files = await countFiles(dir);
  await emit(seq, 'WORKSPACE_PREPARED', {
    baseSha: start,
    defaultBranch: base,
    files,
    tarballSha256: sha(tar),
    // ADR-0122: the branch this run publishes on (runs prepared before it record none).
    branch: runBranch(env.runId),
    ...(cont ? { continuation: continuationPayload(cont) } : {}),
    ...(pin ? baselinePayload(pin) : {}),
  });
  return { baseSha: start, defaultBranch: base };
}

/** What WORKSPACE_PREPARED records that the working copy is rebuilt from. */
interface Prepared {
  baseSha: string;
  /** Digest of the base archive as first extracted (verifies the cached copy). */
  tarballSha256?: string;
}

/** A recorded write that cannot be reproduced: nothing more runs or is published (ADR-0127). */
const recordInvalid = (message: string) =>
  ApplicationFailure.nonRetryable(
    `${message}; the working copy cannot be reproduced from the run's records, so nothing was tested or published`,
    'WorkspaceRecordInvalid',
  );

/**
 * The successful writes as recorded (path and content digest), in event order. ADR-0147: a
 * targeted edit is recorded like a write, with the edited file's whole content and digest.
 * ADR-0164: a deletion is recorded as the path with no digest (`null`, the absent state).
 */
async function recordedWriteDigests(trx: Trx, env: WorkEnvelope): Promise<DigestOp[]> {
  const rows = await sql<{ tool: string; path: string; sha256: string | null }>`
    SELECT e.payload->>'tool' AS tool, e.payload->>'path' AS path, e.payload->>'sha256' AS sha256
    FROM run_events e
    WHERE e.run_id = ${env.runId} AND e.type = 'TOOL_SUCCEEDED' AND e.payload->>'tool' IN ('workspace_write', 'workspace_edit', 'workspace_delete')
    ORDER BY e.seq`.execute(trx);
  // ADR-0161: a run started from another attempt's files applies them first, in pinned order.
  return [
    ...(await inheritedDigests(trx, env.runId)),
    ...rows.rows.map((r) => {
      if (r.tool === 'workspace_delete') {
        if (typeof r.path !== 'string' || !r.path)
          throw recordInvalid('a recorded deletion has no path');
        return { path: r.path, sha256: null };
      }
      if (typeof r.path !== 'string' || typeof r.sha256 !== 'string')
        throw recordInvalid('a recorded write has no path or content digest');
      return { path: r.path, sha256: r.sha256 };
    }),
  ];
}

/**
 * ADR-0127: the committed state of the run's working copy (the base commit plus every recorded
 * write, in order), or null before it is prepared. Changes with every recorded write.
 */
export async function committedState(trx: Trx, env: WorkEnvelope): Promise<string | null> {
  const prepared = await trx
    .selectFrom('run_events')
    .select('payload')
    .where('run_id', '=', env.runId)
    .where('type', '=', 'WORKSPACE_PREPARED')
    .executeTakeFirst();
  if (!prepared) return null;
  return stateOf(
    (prepared.payload as unknown as Prepared).baseSha,
    await recordedWriteDigests(trx, env),
  );
}

/** The base archive: the verified cached copy, or downloaded again at the recorded commit. */
async function baseTarball(
  trx: Trx,
  env: WorkEnvelope,
  target: CodingTarget,
  p: Prepared,
): Promise<Uint8Array> {
  const dir = workspaceDir(env.runId);
  const cached = await cachedTarball(dir, p.baseSha, p.tarballSha256);
  if (cached) return cached;
  const { gh } = await repoService(trx, target);
  const tar = await gh.downloadTarball(target.owner, target.name, p.baseSha).catch(providerFailure);
  await cacheTarball(dir, p.baseSha, tar);
  return tar;
}

/**
 * ADR-0127: makes the working copy hold exactly the committed state and returns that state. A
 * copy whose state is uncertain (lost, partly extracted, or touched by a write that never
 * committed) is rebuilt from the recorded base commit plus every recorded write, replayed in
 * event order from verified artifacts, in a fresh directory exposed only once complete.
 */
export async function ensureWorkspace(
  trx: Trx,
  env: WorkEnvelope,
  target: CodingTarget,
  prepared: Prepared,
): Promise<string> {
  const dir = workspaceDir(env.runId);
  const state = stateOf(prepared.baseSha, await recordedWriteDigests(trx, env));
  if (await workingCopyCurrent(dir, state)) return state;
  const writes = await recordedWrites(trx, env);
  const tar = await baseTarball(trx, env, target, prepared);
  const built = await materialize(dir, prepared.baseSha, tar, writes);
  if (built !== state)
    throw recordInvalid('the recorded writes do not reproduce the recorded state');
  return state;
}

/**
 * Every successful write with its content, in event order. ADR-0127: each artifact must exist
 * for the run and hold exactly the recorded digest; a missing or corrupt one stops everything
 * that depends on the working copy (no test, branch, pull request or report).
 */
export async function recordedWrites(trx: Trx, env: WorkEnvelope): Promise<FileOp[]> {
  const rows = await sql<{
    seq: number;
    tool: string;
    path: string | null;
    sha256: string | null;
    bytes: Buffer | null;
    stored: string | null;
  }>`
    SELECT e.seq, e.payload->>'tool' AS tool, e.payload->>'path' AS path,
           e.payload->>'sha256' AS sha256, a.bytes, a.sha256 AS stored
    FROM run_events e
    LEFT JOIN artifacts a ON e.payload->>'tool' <> 'workspace_delete'
                          AND a.id = (e.payload->>'artifactId')::uuid AND a.run_id = e.run_id
    WHERE e.run_id = ${env.runId} AND e.type = 'TOOL_SUCCEEDED' AND e.payload->>'tool' IN ('workspace_write', 'workspace_edit', 'workspace_delete')
    ORDER BY e.seq`.execute(trx);
  // ADR-0161: inherited files (verified the same way) come first, in pinned order.
  return [
    ...(await inheritedWrites(trx, env.runId)),
    ...rows.rows.map((r): FileOp => {
      // ADR-0164: a deletion is the path with no content (the absent state).
      if (r.tool === 'workspace_delete') {
        if (typeof r.path !== 'string' || !r.path)
          throw recordInvalid(`the deletion recorded at #${r.seq} has no path`);
        return { path: r.path, content: null };
      }
      if (typeof r.path !== 'string' || typeof r.sha256 !== 'string')
        throw recordInvalid(`the write recorded at #${r.seq} has no path or content digest`);
      if (!r.bytes)
        throw recordInvalid(`the content of the write to ${r.path.slice(0, 120)} is missing`);
      const content = Buffer.from(r.bytes).toString('utf8');
      if (sha(r.bytes) !== r.sha256 || r.stored !== r.sha256 || contentSha(content) !== r.sha256)
        throw recordInvalid(
          `the stored content of the write to ${r.path.slice(0, 120)} does not match its digest`,
        );
      return { path: r.path, content };
    }),
  ];
}

export class ToolInputError extends Error {}

/** Executes a workspace tool; returns the model-facing result and extra event payload. */
export async function workspaceTool(
  trx: Trx,
  env: WorkEnvelope,
  companyId: string,
  target: CodingTarget,
  name: string,
  args: Record<string, unknown>,
  /**
   * ADR-0147: the run offers workspace_edit; reads of a whole file then give its revision.
   * ADR-0151 (`pageRevision`): a bounded read may ask for the file's revision too.
   * ADR-0159 (`writeGuard`): a whole-file write must name its precondition.
   * ADR-0164 (`delete`): the run offers workspace_delete.
   */
  opts: { revision?: boolean; pageRevision?: boolean; writeGuard?: boolean; delete?: boolean } = {},
): Promise<{ data: unknown; event: Record<string, unknown> }> {
  const prepared = await trx
    .selectFrom('run_events')
    .select('payload')
    .where('run_id', '=', env.runId)
    .where('type', '=', 'WORKSPACE_PREPARED')
    .executeTakeFirst();
  if (!prepared) throw new ToolInputError('the working copy is not prepared');
  const state = await ensureWorkspace(trx, env, target, prepared.payload as unknown as Prepared);
  const dir = workspaceDir(env.runId);
  try {
    switch (name) {
      case 'workspace_list': {
        // ADR-0127: one deterministic page, continued with a cursor bound to this state.
        const page = await listingPage(dir, { runId: env.runId, state }, args);
        return {
          data: page,
          event: { count: page.files.length, total: page.total, complete: page.complete },
        };
      }
      case 'workspace_read': {
        if (isBoundedRead(args)) {
          // ADR-0136: one bounded page, continued with a cursor bound to this run and state.
          const req = readRequest(args);
          if (req.revision && !opts.pageRevision)
            throw new ToolInputError(
              'revision with a page is not offered on this run; read the whole file (without maxBytes and cursor) for its revision',
            );
          const page = await readWindow(dir, args.path, { runId: env.runId, state }, req);
          // ADR-0147: a page that holds the whole file names its revision.
          const whole = opts.revision && page.start === 0 && page.complete;
          return {
            data:
              whole && page.revision === undefined
                ? { ...page, revision: fileRevision(page.content) }
                : page,
            event: {
              ...windowEvent(page),
              ...(page.revision !== undefined ? { revision: page.revision } : {}),
            },
          };
        }
        const content = await readText(dir, args.path);
        return {
          data: {
            path: args.path,
            content,
            ...(opts.revision ? { revision: fileRevision(content) } : {}),
          },
          event: { path: args.path, bytes: Buffer.byteLength(content) },
        };
      }
      case 'workspace_search': {
        // ADR-0151: one bounded page of a literal search, bound to this run, directory,
        // literal and committed state.
        const req = searchRequest(args);
        const page = await searchWorkspace(dir, req, { runId: env.runId, state });
        return { data: page, event: searchEvent(page, req.literal) };
      }
      case 'workspace_children': {
        // ADR-0156: one page of a directory's immediate entries, bound to this run, directory
        // and committed state.
        const page = await childrenPage(dir, childrenRequest(args), { runId: env.runId, state });
        return { data: page, event: childrenEvent(page) };
      }
      case 'workspace_edit': {
        // ADR-0147: checked against the file's revision and text before anything is written;
        // recorded like a write (the edited file's whole content), so a rebuild, the clean-copy
        // test and the publication reproduce exactly these bytes.
        const req = editRequest(args);
        const e = await editFile(dir, args.path, req);
        await beginWrite(dir, e.path, e.content);
        const rel = await writeText(dir, e.path, e.content);
        const art = await storeArtifact(
          trx,
          env,
          companyId,
          'file_content',
          'text/plain; charset=utf-8',
          e.content,
        );
        return {
          data: { edited: rel, sha256: art.sha256, bytes: e.bytes },
          event: {
            path: rel,
            artifactId: art.id,
            sha256: art.sha256,
            bytes: e.bytes,
            revision: e.revision,
            start: e.start,
            removedBytes: e.removedBytes,
            insertedBytes: e.insertedBytes,
          },
        };
      }
      case 'workspace_write': {
        // ADR-0159: on a guarded run the precondition is checked against the committed working
        // copy (ensured above) before the write is marked pending; a refusal changes nothing.
        const guard = opts.writeGuard ? writeGuardRequest(args) : null;
        const checked = guard ? await checkGuardedWrite(dir, args.path, args.content, guard) : null;
        // ADR-0127: marked pending before disk changes; current only once this run commits it.
        await beginWrite(dir, args.path, args.content);
        const rel = await writeText(dir, args.path, args.content);
        const art = await storeArtifact(
          trx,
          env,
          companyId,
          'file_content',
          'text/plain; charset=utf-8',
          String(args.content),
        );
        return {
          data: checked
            ? { written: rel, sha256: art.sha256, revision: art.sha256, created: checked.created }
            : { written: rel, sha256: art.sha256 },
          event: {
            path: rel,
            artifactId: art.id,
            sha256: art.sha256,
            ...(guard
              ? {
                  precondition: 'ifAbsent' in guard ? 'absent' : 'revision',
                  ...('revision' in guard ? { replaced: guard.revision } : {}),
                }
              : {}),
          },
        };
      }
      case 'workspace_delete': {
        // ADR-0164: checked against the committed working copy (ensured above) before the
        // deletion is marked pending; a refusal changes nothing. Recorded as an ordered
        // operation with the absent state (no artifact), so a rebuild, the clean-copy test and
        // the publication remove exactly this path.
        if (!opts.delete) throw new ToolInputError('workspace_delete is not offered on this run');
        const d = await checkDelete(dir, args.path, args);
        await beginDelete(dir, d.path);
        await removeFile(dir, d.path);
        return {
          data: { deleted: d.path, revision: d.previous },
          event: { path: d.path, deleted: true, previous: d.previous },
        };
      }
      case 'run_tests': {
        const r = await runTests(trx, env, companyId);
        return {
          data: {
            command: r.report.command,
            outcome: r.report.outcome,
            tests: r.report.tests,
            exitCode: r.exitCode,
            timedOut: r.timedOut,
            outputTail: r.tail,
          },
          event: { exitCode: r.exitCode, outcome: r.report.outcome, artifactId: r.artifactId },
        };
      }
      default:
        throw new ToolInputError(`tool ${name} is not a workspace tool`);
    }
  } catch (e) {
    if (e instanceof WorkspacePathError) throw new ToolInputError(e.message);
    if (e instanceof Error && 'code' in e && (e as { code?: string }).code === 'ENOENT')
      throw new ToolInputError('no such file');
    throw e;
  }
}

/**
 * Runs the run's test profile (ADR-0074) in the sandbox — its fixed command in its pinned image,
 * within its timeout — and stores the full log as an artifact.
 */
export async function runTests(
  trx: Trx,
  env: WorkEnvelope,
  companyId: string,
  /** ADR-0127: final verification runs in a clean copy, never the working copy. */
  dir: string = workspaceDir(env.runId),
): Promise<{
  exitCode: number | null;
  timedOut: boolean;
  passed: boolean;
  artifactId: string;
  sha256: string;
  tail: string;
  report: TestReportData;
  /** ADR-0122: the raw runner output and the full stored log (for a repair message). */
  sandbox: PoolSandboxResult;
  log: string;
}> {
  const profile = await runTestProfile(trx, env);
  const r = await runTestRunner(dir, profile);
  const log = testLog(r, profile.runner);
  const art = await storeArtifact(
    trx,
    env,
    companyId,
    'test_log',
    'text/plain; charset=utf-8',
    log,
  );
  const report = testReport(profile, r, art.sha256);
  return {
    exitCode: r.exitCode,
    timedOut: r.timedOut,
    passed: report.passed,
    artifactId: art.id,
    sha256: art.sha256,
    tail: log.slice(-4000),
    report,
    sandbox: r,
    log,
  };
}

/**
 * Publishes the agent's changes as a pull request in the provider's repository (CAP/LIF-003):
 * re-runs the tests, commits the changed files on the run's branch, opens (or recovers) the PR
 * — as a draft when tests fail — and records the PR, evidence and event. Returns null when the
 * agent changed nothing.
 *
 * NFR-003 / ADR-0122: idempotent per branch, so an activity retried after a lost acknowledgement
 * reuses what an earlier attempt created, but only after verifying it holds exactly the tested
 * tree (`publishVerified`); a mismatch is recorded as PUBLICATION_CONFLICT with what was observed,
 * and nothing is recorded as published.
 *
 * ADR-0122 repair: with `repair` (the run's one repair is still available), a repairable test
 * failure is recorded (SANDBOX_EXECUTED + TEST_REPAIR_REQUESTED) and returned to the workflow
 * instead of publishing. A retry of that same attempt returns the same repair.
 */
export type HostedPublication =
  | { kind: 'published'; url: string; number: number; draft: boolean; testsPassed: boolean | null }
  | { kind: 'repair'; message: string }
  | { kind: 'conflict'; message: string }
  /** ADR-0169: the final tests did not pass; nothing was written to the repository. */
  | { kind: 'withheld'; reason: string }
  /** ADR-0179: the run must change the repository and its final files change nothing. */
  | ({ kind: 'unchanged' } & Unchanged);

/**
 * ADR-0169: the publication withheld at `seq` (its PUBLICATION_WITHHELD), or null. A retried
 * publication of that attempt returns the recorded decision instead of testing again.
 */
export async function withheldAt(
  trx: Trx,
  env: WorkEnvelope,
  seq: number,
): Promise<PublicationWithheld | null> {
  const r = await trx
    .selectFrom('run_events')
    .select('payload')
    .where('run_id', '=', env.runId)
    .where('type', '=', 'PUBLICATION_WITHHELD')
    .where('seq', '=', seq)
    .executeTakeFirst();
  return r ? (r.payload as unknown as PublicationWithheld) : null;
}

/** The first report of a repaired run, as TEST_REPAIR_REQUESTED recorded it. */
export interface RepairRequested {
  revision: string;
  artifactId: string;
  logSha256: string;
  report: TestReportData;
}

export async function repairRequested(
  trx: Trx,
  env: WorkEnvelope,
): Promise<{ seq: number; payload: RepairRequested } | null> {
  const r = await trx
    .selectFrom('run_events')
    .select(['seq', 'payload'])
    .where('run_id', '=', env.runId)
    .where('type', '=', 'TEST_REPAIR_REQUESTED')
    .orderBy('seq')
    .executeTakeFirst();
  return r ? { seq: r.seq, payload: r.payload as unknown as RepairRequested } : null;
}

/** ADR-0122: what the final evidence says about a repaired run's first report. */
export const repairSummary = (first: RepairRequested, finalRevision: string) => ({
  firstReport: {
    revision: first.revision,
    outcome: first.report.outcome,
    tests: first.report.tests,
    failed: first.report.failed,
    artifactId: first.artifactId,
    logSha256: first.logSha256,
  },
  changedByRepair: first.revision !== finalRevision,
});

export async function artifactText(trx: Trx, id: string): Promise<string> {
  const a = await trx
    .selectFrom('artifacts')
    .select('bytes')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  return Buffer.from(a.bytes).toString('utf8');
}

export async function publishChanges(
  trx: Trx,
  env: WorkEnvelope,
  run: { company_id: string; task_id: string; agent_id: string; correlation_id: string | null },
  target: CodingTarget,
  taskTitle: string,
  seq: number,
  emit: Emit,
  opts: {
    repair?: boolean;
    /** ADR-0169: the run's pinned choice to publish only if the final tests pass. */
    onlyIfGreen?: boolean;
    /** ADR-0179: the run's pinned choice that it must leave a net repository change. */
    requireChange?: boolean;
    /** ADR-0179: the workflow has allowance left for the run's one correction. */
    correct?: boolean;
  } = {},
): Promise<HostedPublication | null> {
  const existing = await trx
    .selectFrom('pull_requests')
    .selectAll()
    .where('run_id', '=', env.runId)
    .executeTakeFirst();
  if (existing)
    return {
      kind: 'published',
      url: existing.url,
      number: existing.number,
      draft: false,
      testsPassed: null as boolean | null,
    };
  const prepared = await trx
    .selectFrom('run_events')
    .select('payload')
    .where('run_id', '=', env.runId)
    .where('type', '=', 'WORKSPACE_PREPARED')
    .executeTakeFirst();
  if (!prepared) return null;
  const { baseSha, defaultBranch, continuation } = prepared.payload as unknown as Prepared & {
    defaultBranch: string;
    continuation?: PreparedContinuation;
  };
  const branch = publicationBranch(env.runId, prepared.payload as { branch?: unknown });
  // ADR-0169: a retry of the attempt that withheld the publication returns that decision.
  const held = await withheldAt(trx, env, seq + 1);
  if (held) return { kind: 'withheld', reason: withheldReason(held.report, held.revision) };
  // A retry of the attempt that offered the repair returns the same repair (nothing published).
  const first = await repairRequested(trx, env);
  if (first && first.seq === seq + 1)
    return {
      kind: 'repair',
      message: repairMessage(
        first.payload.report,
        await artifactText(trx, first.payload.artifactId),
      ),
    };
  // ADR-0179: a retry of the attempt that found no change returns that decision.
  const missing = await changeMissingAt(trx, env, seq + 1);
  if (missing) return { kind: 'unchanged', ...unchangedOutcome(missing) };
  // ADR-0127: the tested tree, the published tree and the revision all come from the recorded
  // writes (verified artifacts), never from what the working copy holds on disk.
  const writes = await recordedWrites(trx, env);
  const files = finalFiles(writes);
  const revision = workspaceRevision(baseSha, files);
  // ADR-0179: judged on that recorded tree against the base, before any test or provider write.
  const unchanged = () =>
    recordChangeMissing(
      trx,
      env,
      seq,
      { revision, baseSha, operations: writes.length, paths: files.length },
      opts.correct === true,
      emit,
    ).then((u) => ({ kind: 'unchanged' as const, ...u }));
  if (writes.length === 0) return opts.requireChange ? unchanged() : null;
  const clean = await cleanCopy(
    workspaceDir(env.runId),
    baseSha,
    await baseTarball(trx, env, target, prepared.payload as unknown as Prepared),
    files,
  );
  if (opts.requireChange && !holdsNetChange(clean)) {
    await clean.remove();
    return unchanged();
  }
  // ADR-0164: the tree changes are the writes plus the deletions of paths the base holds.
  const { changes, deleted } = clean;
  let tests: Awaited<ReturnType<typeof runTests>>;
  try {
    tests = await runTests(trx, env, run.company_id, clean.dir);
  } finally {
    await clean.remove();
  }
  // ADR-0122: one repair per run, never after one was offered (whatever the workflow asks).
  const repair =
    opts.repair === true && first === null && repairableFailure(tests.report, tests.sandbox);
  await emit(seq, 'SANDBOX_EXECUTED', {
    purpose: 'pre-publish verification',
    exitCode: tests.exitCode,
    timedOut: tests.timedOut,
    artifactId: tests.artifactId,
    report: tests.report,
    revision,
    verifiedIn: 'clean_copy',
    ...(deleted.length ? { deleted } : {}),
    ...(repair ? { repair: 'offered' } : first ? { repair: 'after_repair' } : {}),
    ...(!repair && opts.onlyIfGreen && !tests.passed ? { publication: 'withheld' } : {}),
  });
  // ADR-0169: decided on this report of the final revision, before any repository write (an
  // earlier passing test never counts). The repair, when offered, comes first.
  if (!repair && opts.onlyIfGreen && !tests.passed) {
    await emit(seq + 1, 'PUBLICATION_WITHHELD', {
      revision,
      artifactId: tests.artifactId,
      logSha256: tests.sha256,
      report: tests.report,
      ...(deleted.length ? { deleted } : {}),
      ...(first ? { afterRepair: true } : {}),
    } satisfies PublicationWithheld & Record<string, unknown>);
    return { kind: 'withheld', reason: withheldReason(tests.report, revision) };
  }
  if (repair) {
    await emit(seq + 1, 'TEST_REPAIR_REQUESTED', {
      revision,
      artifactId: tests.artifactId,
      logSha256: tests.sha256,
      report: tests.report,
    } satisfies RepairRequested);
    return { kind: 'repair', message: repairMessage(tests.report, tests.log) };
  }

  const { gh, token } = await repoService(trx, target);
  const text = pullRequestText({
    runId: env.runId,
    taskTitle,
    paths: writtenFiles(files).map((f) => f.path),
    report: tests.report,
    continuation: continuation
      ? { number: continuation.number, headSha: continuation.headSha }
      : null,
    deleted,
  });
  const published = await publishVerified(gh, target.owner, target.name, {
    branch,
    baseSha,
    base: defaultBranch,
    commitMessage: text.commitMessage,
    changes,
    title: text.title,
    body: redact(text.body, [token]),
    draft: !tests.passed,
  }).catch(providerFailure);
  if (published.status === 'conflict') {
    await emit(seq + 1, 'PUBLICATION_CONFLICT', {
      ...published.conflict,
      revision,
      correlationId: correlationOf(run),
    });
    return { kind: 'conflict', message: published.conflict.message };
  }
  const { commit, pr, recovered } = published;
  const repaired = first ? repairSummary(first.payload, revision) : null;
  const prRow = await trx
    .insertInto('pull_requests')
    .values({
      tenant_id: env.tenantId,
      company_id: run.company_id,
      repository_id: target.repositoryId,
      task_id: run.task_id,
      run_id: env.runId,
      number: pr.number,
      url: pr.url,
      head_branch: branch,
      head_sha: commit.sha,
      base_branch: defaultBranch,
      // A replacement's base is the original pull request's base commit (ADR-0074).
      base_sha: continuation?.baseSha ?? baseSha,
      state: pr.state,
      observed_at: new Date(),
      continues_pull_request_id: continuation?.pullRequestId ?? null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await trx
    .insertInto('evidence_records')
    .values([
      {
        tenant_id: env.tenantId,
        company_id: run.company_id,
        subject_type: 'pull_request',
        subject_id: prRow.id,
        evidence_type: 'pull_request',
        origin: 'github',
        artifact_uri: pr.url,
        summary: JSON.stringify({
          number: pr.number,
          headSha: commit.sha,
          treeSha: commit.treeSha,
          baseSha: continuation?.baseSha ?? baseSha,
          branch,
          files: files.map((f) => f.path),
          ...(deleted.length ? { deleted } : {}),
          draft: !tests.passed,
          revision,
          ...(recovered ? { recovered: true } : {}),
          ...(continuation
            ? { continues: { number: continuation.number, headSha: continuation.headSha } }
            : {}),
        }),
        verifier_id: run.agent_id,
      },
      {
        tenant_id: env.tenantId,
        company_id: run.company_id,
        subject_type: 'pull_request',
        subject_id: prRow.id,
        evidence_type: 'provider_test',
        origin: `sandbox:${tests.report.command}`,
        artifact_uri: `artifact:${tests.artifactId}`,
        content_sha256: tests.sha256,
        // ADR-0122: the report of the tree the pull request holds (bound by revision and tree).
        summary: JSON.stringify({
          ...tests.report,
          revision,
          treeSha: commit.treeSha,
          ...(deleted.length ? { deleted } : {}),
          ...(repaired ? { testRepair: repaired } : {}),
        }),
        verifier_id: run.agent_id,
      },
    ])
    .execute();
  await emit(seq + 1, 'PR_OPENED', {
    url: pr.url,
    number: pr.number,
    headSha: commit.sha,
    treeSha: commit.treeSha,
    branch,
    testsPassed: tests.passed,
    testOutcome: tests.report.outcome,
    draft: !tests.passed,
    revision,
    ...(deleted.length ? { deleted } : {}),
    ...(recovered ? { recovered: true } : {}),
    ...(repaired ? { testRepair: repaired } : {}),
    ...(continuation ? { continuesNumber: continuation.number } : {}),
    correlationId: correlationOf(run),
  });
  return {
    kind: 'published',
    url: pr.url,
    number: pr.number,
    draft: !tests.passed,
    testsPassed: tests.passed,
  };
}

/** Records an agent-authored design concept for the task's brief (DES-002). Rendering is done by the API. */
export async function submitDesignConcept(
  trx: Trx,
  env: WorkEnvelope,
  run: { company_id: string; task_id: string; agent_id: string },
  args: Record<string, unknown>,
) {
  const title = typeof args.title === 'string' ? args.title.trim() : '';
  const rationale = typeof args.rationale === 'string' ? args.rationale.trim() : '';
  const html = typeof args.html === 'string' ? args.html : '';
  if (title.length < 1 || title.length > 200)
    throw new ToolInputError('title must be 1-200 characters');
  if (rationale.length < 1 || rationale.length > 5000)
    throw new ToolInputError('rationale must be 1-5000 characters');
  if (html.length < 20 || Buffer.byteLength(html) > 200_000)
    throw new ToolInputError('html must be a complete document under 200 KB');
  const task = await trx
    .selectFrom('tasks')
    .select('design_brief_id')
    .where('id', '=', run.task_id)
    .executeTakeFirstOrThrow();
  if (!task.design_brief_id) throw new ToolInputError('this task has no design brief');
  // DES-002: only design agents submit concepts (the database enforces the same rule).
  const agent = await trx
    .selectFrom('agents')
    .select('design_role')
    .where('id', '=', run.agent_id)
    .executeTakeFirst();
  if (!agent || agent.design_role === 'none')
    throw new ToolInputError(
      'this AI employee holds no design role (product designer or creative director), so it cannot submit design concepts',
    );
  const art = await storeArtifact(
    trx,
    env,
    run.company_id,
    'prototype',
    'text/html; charset=utf-8',
    html,
  );
  const c = await trx
    .insertInto('design_concepts')
    .values({
      tenant_id: env.tenantId,
      company_id: run.company_id,
      brief_id: task.design_brief_id,
      title,
      rationale,
      prototype_artifact_id: art.id,
      author_type: 'agent',
      author_id: run.agent_id,
      run_id: env.runId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return {
    data: { conceptId: c.id, status: 'submitted for rendering and human review' },
    event: { conceptId: c.id, artifactId: art.id },
  };
}
