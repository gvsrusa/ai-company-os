import { createHash, randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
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
import { pullRequestText, testLog, testReport, type TestReportData } from './pool-contract.js';
import {
  extractTarball,
  listFiles,
  readText,
  workspaceDir,
  writeText,
  WorkspacePathError,
} from './workspace.js';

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

/** Provider errors: transient ones are retried by Temporal, permanent ones fail the run. */
export function providerFailure(e: unknown): never {
  if (e instanceof ProviderError && !e.transient)
    throw ApplicationFailure.nonRetryable(e.message, 'ProviderError');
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
    const p = prior.payload as { baseSha: string; defaultBranch: string };
    await ensureWorkspace(trx, env, target, p.baseSha);
    return { baseSha: p.baseSha, defaultBranch: p.defaultBranch };
  }
  const cont = await runContinuation(trx, env);
  if (cont) assertContinuationRepository(cont, target);
  const { gh } = await repoService(trx, target);
  const repo = await gh.getRepository(target.owner, target.name).catch(providerFailure);
  let start = repo.headSha;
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
  const tar = await gh.downloadTarball(target.owner, target.name, start).catch(providerFailure);
  await extractTarball(workspaceDir(env.runId), tar);
  const files = await listFiles(workspaceDir(env.runId));
  await emit(seq, 'WORKSPACE_PREPARED', {
    baseSha: start,
    defaultBranch: base,
    files: files.length,
    tarballSha256: sha(tar),
    ...(cont ? { continuation: continuationPayload(cont) } : {}),
  });
  return { baseSha: start, defaultBranch: base };
}

/**
 * Rebuilds a lost working copy (e.g. the run resumed on another worker after a crash): the base
 * commit plus every recorded `workspace_write`, replayed in event order from stored artifacts.
 */
export async function ensureWorkspace(
  trx: Trx,
  env: WorkEnvelope,
  target: CodingTarget,
  baseSha: string,
): Promise<void> {
  const dir = workspaceDir(env.runId);
  const exists = await access(dir).then(
    () => true,
    () => false,
  );
  if (exists) return;
  const { gh } = await repoService(trx, target);
  await extractTarball(
    dir,
    await gh.downloadTarball(target.owner, target.name, baseSha).catch(providerFailure),
  );
  const writes = await recordedWrites(trx, env);
  for (const w of writes) await writeText(dir, w.path, w.content);
}

export async function recordedWrites(
  trx: Trx,
  env: WorkEnvelope,
): Promise<{ path: string; content: string }[]> {
  const rows = await sql<{ path: string; bytes: Buffer }>`
    SELECT e.payload->>'path' AS path, a.bytes
    FROM run_events e JOIN artifacts a ON a.id = (e.payload->>'artifactId')::uuid
    WHERE e.run_id = ${env.runId} AND e.type = 'TOOL_SUCCEEDED' AND e.payload->>'tool' = 'workspace_write'
    ORDER BY e.seq`.execute(trx);
  return rows.rows.map((r) => ({ path: r.path, content: r.bytes.toString('utf8') }));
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
): Promise<{ data: unknown; event: Record<string, unknown> }> {
  const prepared = await trx
    .selectFrom('run_events')
    .select('payload')
    .where('run_id', '=', env.runId)
    .where('type', '=', 'WORKSPACE_PREPARED')
    .executeTakeFirst();
  if (!prepared) throw new ToolInputError('the working copy is not prepared');
  await ensureWorkspace(trx, env, target, (prepared.payload as { baseSha: string }).baseSha);
  const dir = workspaceDir(env.runId);
  try {
    switch (name) {
      case 'workspace_list': {
        const files = await listFiles(
          dir,
          typeof args.path === 'string' && args.path !== '' ? args.path : '.',
        );
        return { data: { files }, event: { count: files.length } };
      }
      case 'workspace_read': {
        const content = await readText(dir, args.path);
        return {
          data: { path: args.path, content },
          event: { path: args.path, bytes: Buffer.byteLength(content) },
        };
      }
      case 'workspace_write': {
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
          data: { written: rel, sha256: art.sha256 },
          event: { path: rel, artifactId: art.id, sha256: art.sha256 },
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
): Promise<{
  exitCode: number | null;
  timedOut: boolean;
  passed: boolean;
  artifactId: string;
  sha256: string;
  tail: string;
  report: TestReportData;
}> {
  const profile = await runTestProfile(trx, env);
  const r = await runTestRunner(workspaceDir(env.runId), profile);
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
  };
}

/**
 * Publishes the agent's changes as a pull request in the provider's repository (CAP/LIF-003):
 * re-runs the tests, commits the changed files on a run-specific branch, opens (or finds) the PR
 * — as a draft when tests fail — and records the PR, evidence and event. Returns null when the
 * agent changed nothing.
 */
/**
 * Provider side of publishing (NFR-003): idempotent per branch, so an activity retried after a
 * lost acknowledgement (the provider created the branch or the pull request but the answer never
 * arrived, or the database transaction that records it rolled back) reuses what exists instead of
 * creating a second pull request. The branch is per run; `commitToNewBranch` reuses an existing
 * branch's commit, and an existing pull request for the branch is found before one is opened.
 */
export async function ensurePullRequest(
  gh: RepositoryService,
  owner: string,
  name: string,
  input: {
    branch: string;
    baseSha: string;
    base: string;
    commitMessage: string;
    changes: { path: string; content: string }[];
    title: string;
    body: string;
    /** ADR-0074: opened as a draft unless the pre-publication tests passed. */
    draft?: boolean;
  },
) {
  const commit = await gh.commitToNewBranch(
    owner,
    name,
    input.branch,
    input.baseSha,
    input.commitMessage,
    input.changes,
  );
  const pr =
    (await gh.findPullRequest(owner, name, input.branch)) ??
    (await gh.openPullRequest(owner, name, {
      head: input.branch,
      base: input.base,
      title: input.title,
      body: input.body,
      ...(input.draft ? { draft: true } : {}),
    }));
  return { commit, pr };
}

export async function publishChanges(
  trx: Trx,
  env: WorkEnvelope,
  run: { company_id: string; task_id: string; agent_id: string; correlation_id: string | null },
  target: CodingTarget,
  taskTitle: string,
  seq: number,
  emit: Emit,
) {
  const existing = await trx
    .selectFrom('pull_requests')
    .selectAll()
    .where('run_id', '=', env.runId)
    .executeTakeFirst();
  if (existing)
    return {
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
  const { baseSha, defaultBranch, continuation } = prepared.payload as {
    baseSha: string;
    defaultBranch: string;
    continuation?: PreparedContinuation;
  };
  await ensureWorkspace(trx, env, target, baseSha);
  const writes = await recordedWrites(trx, env);
  if (writes.length === 0) return null;
  const finalContent = new Map<string, string>();
  for (const w of writes) finalContent.set(w.path, await readText(workspaceDir(env.runId), w.path));

  const tests = await runTests(trx, env, run.company_id);
  await emit(seq, 'SANDBOX_EXECUTED', {
    purpose: 'pre-publish verification',
    exitCode: tests.exitCode,
    timedOut: tests.timedOut,
    artifactId: tests.artifactId,
    report: tests.report,
  });

  const { gh, token } = await repoService(trx, target);
  const branch = `aicos/run-${env.runId.slice(0, 8)}`;
  const text = pullRequestText({
    runId: env.runId,
    taskTitle,
    paths: [...finalContent.keys()],
    report: tests.report,
    continuation: continuation
      ? { number: continuation.number, headSha: continuation.headSha }
      : null,
  });
  const { commit, pr } = await ensurePullRequest(gh, target.owner, target.name, {
    branch,
    baseSha,
    base: defaultBranch,
    commitMessage: text.commitMessage,
    changes: [...finalContent].map(([path, content]) => ({ path, content })),
    title: text.title,
    body: redact(text.body, [token]),
    draft: !tests.passed,
  }).catch(providerFailure);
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
          baseSha: continuation?.baseSha ?? baseSha,
          branch,
          files: [...finalContent.keys()],
          draft: !tests.passed,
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
        summary: JSON.stringify(tests.report),
        verifier_id: run.agent_id,
      },
    ])
    .execute();
  await emit(seq + 1, 'PR_OPENED', {
    url: pr.url,
    number: pr.number,
    headSha: commit.sha,
    branch,
    testsPassed: tests.passed,
    testOutcome: tests.report.outcome,
    draft: !tests.passed,
    ...(continuation ? { continuesNumber: continuation.number } : {}),
    correlationId: correlationOf(run),
  });
  return { url: pr.url, number: pr.number, draft: !tests.passed, testsPassed: tests.passed };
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
