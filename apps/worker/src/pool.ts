import { createHash } from 'node:crypto';
import { access } from 'node:fs/promises';
import type { Logger } from 'pino';
import type { z } from 'zod';
import { ModelError } from '@aicos/agent-runtime';
import type { POOL_JOB_ERROR_TYPES, PoolJobKind } from '@aicos/domain';
import {
  GitHubRepositoryService,
  ProviderError,
  redact,
  resolveTenantEnvSecret,
  SecretUnavailable,
  type RepositoryService,
} from '@aicos/integrations';
import type { ModelRegistry } from './models.js';
import { runInSandbox } from './sandbox.js';
import {
  extractTarball,
  listFiles,
  readText,
  workspaceDir,
  writeText,
  WorkspacePathError,
} from './workspace.js';
import {
  firstIssue,
  PoolModelInput,
  PoolPrepareInput,
  PoolPublishInput,
  PoolWorkspaceToolInput,
  pullRequestText,
  testLog,
  type PoolModelOutcome,
  type PoolPrepared,
  type PoolPublished,
  type PoolRepo,
  type PoolSandboxResult,
  type PoolWorkspaceToolResult,
} from './pool-contract.js';

/**
 * Work of a private worker pool (RUN-012, ADR-0035, ADR-0046). It runs on customer-hosted
 * infrastructure with no database access: every input arrives as the data of one leased job and
 * every result is returned as data for the platform worker to re-validate and persist.
 * Credentials (model endpoint keys, repository token) are references the pool resolves from its
 * own environment; the platform never sends a secret.
 */
export interface PoolDeps {
  /** The tenant this pool belongs to (from its heartbeat); work for any other tenant is refused. */
  tenantId: string;
  modelFor: ModelRegistry;
  log: Logger;
  /** Repository adapter for a resolved token (tests point it at a local stand-in). */
  repoFor?: (token: string) => RepositoryService;
}

const sha = (b: Uint8Array | string) => `sha256:${createHash('sha256').update(b).digest('hex')}`;

export type PoolJobErrorType = (typeof POOL_JOB_ERROR_TYPES)[number];

/** A job failure reported to the platform (`/fail`); retryable ones may be dispatched again. */
export class PoolJobError extends Error {
  constructor(
    readonly type: PoolJobErrorType,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'PoolJobError';
  }
}

function parsed<T>(schema: z.ZodType<T>, v: unknown): T {
  const r = schema.safeParse(v);
  if (!r.success)
    throw new PoolJobError('PoolInputInvalid', `invalid pool job input: ${firstIssue(r.error)}`);
  return r.data;
}

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

/** Provider errors: transient ones may be retried by the platform, permanent ones fail the step. */
function providerFailure(e: unknown): never {
  if (e instanceof ProviderError) throw new PoolJobError('ProviderError', e.message, e.transient);
  throw e;
}

export function createPoolActivities(deps: PoolDeps) {
  const ownTenant = (tenantId: string) => {
    if (tenantId !== deps.tenantId)
      throw new PoolJobError(
        'PoolTenantMismatch',
        'this private worker pool serves another organization',
      );
  };

  const repo = (r: PoolRepo): { gh: RepositoryService; token: string } => {
    ownTenant(r.tenantId);
    try {
      // The repository token is the customer's own, held in this pool's environment.
      const token = resolveTenantEnvSecret(r.credentialRef, r.tenantId);
      return {
        gh: deps.repoFor ? deps.repoFor(token) : new GitHubRepositoryService(token),
        token,
      };
    } catch (e) {
      if (e instanceof SecretUnavailable)
        throw new PoolJobError(
          'SecretUnavailable',
          `${e.message} (the private worker resolves repository credentials from its own environment)`,
        );
      throw e;
    }
  };

  const sandbox = (dir: string): Promise<PoolSandboxResult> =>
    runInSandbox({ workspaceDir: dir, argv: ['node', '--test'], timeoutMs: 120_000 });

  return {
    /** One model call on the pool's own models; provider failures are returned as data. */
    async poolModelCall(raw: unknown, signal: AbortSignal): Promise<PoolModelOutcome> {
      const input = parsed(PoolModelInput, raw);
      ownTenant(input.tenantId);
      const started = Date.now();
      let adapter;
      try {
        adapter = deps.modelFor(input.route, {
          tenantId: input.tenantId,
          endpoint: input.endpoint,
        });
      } catch (e) {
        return {
          ok: false,
          transient: false,
          error:
            `model route ${input.route} is unavailable on this private worker: ${(e as Error).message}`.slice(
              0,
              1000,
            ),
          latencyMs: 0,
        };
      }
      try {
        const res = await adapter.chat({
          messages: input.messages,
          tools: input.tools,
          timeoutMs: 150_000,
          signal,
        });
        return {
          ok: true,
          adapter: { id: adapter.id, provider: adapter.provider, model: adapter.model },
          response: {
            content: res.content,
            toolCalls: res.toolCalls,
            promptTokens: res.promptTokens,
            completionTokens: res.completionTokens,
            durationMs: Math.max(0, Math.round(res.durationMs)),
            ...(res.usageReported === undefined ? {} : { usageReported: res.usageReported }),
          },
          latencyMs: Date.now() - started,
        };
      } catch (e) {
        if (signal.aborted) throw e;
        return {
          ok: false,
          transient: e instanceof ModelError && e.transient,
          error: (e instanceof ModelError ? e.message : 'model call failed').slice(0, 1000),
          latencyMs: Date.now() - started,
        };
      }
    },

    /**
     * Downloads the repository with the pool's own token (the default-branch head, or a recorded
     * base commit plus the recorded writes when the working copy was lost).
     */
    async poolPrepareWorkspace(raw: unknown): Promise<PoolPrepared> {
      const input = parsed(PoolPrepareInput, raw);
      const { gh } = repo(input.repo);
      const info = await gh.getRepository(input.repo.owner, input.repo.name).catch(providerFailure);
      const baseSha = input.baseSha ?? info.headSha;
      const tar = await gh
        .downloadTarball(input.repo.owner, input.repo.name, baseSha)
        .catch(providerFailure);
      const dir = workspaceDir(input.repo.runId);
      try {
        await extractTarball(dir, tar);
        for (const w of input.writes) await writeText(dir, w.path, w.content);
      } catch (e) {
        if (e instanceof WorkspacePathError)
          throw new PoolJobError('RepositoryNotReady', e.message);
        throw e;
      }
      const files = await listFiles(dir);
      return {
        baseSha,
        defaultBranch: info.defaultBranch,
        files: files.length,
        tarballSha256: sha(tar),
      };
    },

    /** Workspace tools and sandboxed tests in the pool's working copy. */
    async poolWorkspaceTool(raw: unknown): Promise<PoolWorkspaceToolResult> {
      const input = parsed(PoolWorkspaceToolInput, raw);
      ownTenant(input.repo.tenantId);
      const dir = workspaceDir(input.repo.runId);
      if (!(await exists(dir))) return { status: 'lost' };
      const args = input.arguments;
      try {
        switch (input.name) {
          case 'workspace_list':
            return {
              status: 'listed',
              files: await listFiles(
                dir,
                typeof args.path === 'string' && args.path !== '' ? args.path : '.',
              ),
            };
          case 'workspace_read':
            return {
              status: 'read',
              path: String(args.path),
              content: await readText(dir, args.path),
            };
          case 'workspace_write':
            return { status: 'written', path: await writeText(dir, args.path, args.content) };
          case 'run_tests':
            return { status: 'tested', sandbox: await sandbox(dir) };
        }
      } catch (e) {
        if (e instanceof WorkspacePathError) return { status: 'error', message: e.message };
        if (e instanceof Error && 'code' in e && (e as { code?: string }).code === 'ENOENT')
          return { status: 'error', message: 'no such file' };
        throw e;
      }
    },

    /**
     * Verifies in the sandbox, commits the changed files on the run branch and opens (or finds)
     * the pull request with the pool's own token.
     */
    async poolPublish(raw: unknown): Promise<PoolPublished> {
      const input = parsed(PoolPublishInput, raw);
      const dir = workspaceDir(input.repo.runId);
      ownTenant(input.repo.tenantId);
      if (!(await exists(dir))) return { status: 'lost' };
      const { gh, token } = repo(input.repo);
      const files = [];
      for (const path of input.paths) files.push({ path, content: await readText(dir, path) });
      const tests = await sandbox(dir);
      const passed = tests.exitCode === 0 && !tests.timedOut;
      const text = pullRequestText({
        runId: input.repo.runId,
        taskTitle: input.taskTitle,
        paths: input.paths,
        passed,
        exitCode: tests.exitCode,
        timedOut: tests.timedOut,
        logSha256: sha(Buffer.from(testLog(tests), 'utf8')),
      });
      const { owner, name } = input.repo;
      const commit = await gh
        .commitToNewBranch(owner, name, input.branch, input.baseSha, text.commitMessage, files)
        .catch(providerFailure);
      const pr =
        (await gh.findPullRequest(owner, name, input.branch).catch(providerFailure)) ??
        (await gh
          .openPullRequest(owner, name, {
            head: input.branch,
            base: input.defaultBranch,
            title: text.title,
            body: redact(text.body, [token]),
          })
          .catch(providerFailure));
      deps.log.info({ runId: input.repo.runId, pr: pr.number }, 'pool published changes');
      return {
        status: 'published',
        sandbox: tests,
        commitSha: commit.sha,
        pr: { number: pr.number, url: pr.url, state: pr.state },
      };
    },
  };
}

export type PoolActivities = ReturnType<typeof createPoolActivities>;

/** Which pool activity serves each job kind (ADR-0046). */
export function poolJobHandler(
  activities: PoolActivities,
  kind: PoolJobKind,
): (input: unknown, signal: AbortSignal) => Promise<unknown> {
  switch (kind) {
    case 'model_step':
      return (i, s) => activities.poolModelCall(i, s);
    case 'prepare_workspace':
      return (i) => activities.poolPrepareWorkspace(i);
    case 'workspace_tool':
    case 'run_tests':
      return (i) => activities.poolWorkspaceTool(i);
    case 'publish':
      return (i) => activities.poolPublish(i);
  }
}
