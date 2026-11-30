import { createHash } from 'node:crypto';
import { access } from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from 'pino';
import type { z } from 'zod';
import { ModelError } from '@aicos/agent-runtime';
import {
  DEFAULT_TEST_PROFILE,
  type POOL_JOB_ERROR_TYPES,
  type PoolJobKind,
  type TestProfileSnapshot,
  type TestRunner,
} from '@aicos/domain';
import {
  GitHubRepositoryService,
  ProviderError,
  redact,
  resolveTenantEnvSecret,
  SecretUnavailable,
  type RepositoryService,
} from '@aicos/integrations';
import type { ModelRegistry } from './models.js';
import { runTestRunner, SandboxAborted } from './sandbox.js';
import { publishVerified, workspaceRevision } from './publication.js';
import { poolBaselineTests } from './pool-baseline.js';
import { poolPlanCall } from './pool-planning.js';
import { readWindow } from './read-window.js';
import { searchRequest, searchWorkspace } from './workspace-search.js';
import { childrenPage, childrenRequest } from './workspace-children.js';
import { editFile, editRequest } from './workspace-edit.js';
import { checkGuardedWrite } from './workspace-write-guard.js';
import { checkDelete, removeFile } from './workspace-delete.js';
import {
  countFiles,
  LIST_PAGE_SIZE,
  listFiles,
  readText,
  workspaceDir,
  writeText,
  WorkspacePathError,
} from './workspace.js';
import {
  beginDelete,
  beginWrite,
  cacheTarball,
  cachedTarball,
  cleanCopy,
  forgetWorkingCopy,
  holdsNetChange,
  listingPage,
  materialize,
  materializeCompact,
  workingCopyCurrent,
  writtenFiles,
  type FileOp,
  type PublishedDeletion,
} from './working-copy.js';
import {
  firstIssue,
  PoolModelInput,
  PoolPrepareInput,
  PoolPublishInput,
  PoolWorkspaceToolInput,
  pullRequestText,
  repairableFailure,
  testLog,
  testReport,
  unsupportedLog,
  type PoolModelOutcome,
  type PoolPrepared,
  type PoolPublished,
  type PoolRepo,
  type PoolSandboxResult,
  type PoolWorkspaceToolResult,
} from './pool-contract.js';
import { trackMutations } from './lease-mutations.js';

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
  /**
   * Test runners this pool offers (PRIVATE_POOL_TEST_RUNNERS, ADR-0074); default Node.js only.
   * A run whose profile names another runner gets no test run and a draft pull request.
   */
  testRunners?: readonly TestRunner[];
  /**
   * The pool's own cap on one call's output (PRIVATE_POOL_MAX_OUTPUT_TOKENS, ADR-0119). The
   * call is sent with the smaller of it and the platform's allowance; unset, the platform's.
   */
  maxOutputTokens?: number;
  /**
   * Where this worker keeps its working copies (default: the host's temporary directory). Two
   * workers of one pool may have separate disks; ADR-0132 recovery never assumes a shared one.
   */
  workspaceRoot?: string;
}

/** ADR-0119: the allowance a pool call is sent with (the smaller one wins). */
export function poolOutputAllowance(
  platform: number | undefined,
  pool: number | undefined,
): number | undefined {
  if (platform === undefined) return pool;
  return pool === undefined ? platform : Math.min(platform, pool);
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

/**
 * ADR-0155: the repository adapter of one leased job. Every provider call starts only while the
 * job still holds its lease; after the signal aborts, none starts (a call already sent is not
 * cut off: its outcome is left for verified recovery). Mutations sent are recorded so a lost
 * claim can name what a replacement worker must verify.
 */
const PROVIDER_MUTATIONS = new Set([
  'commitToNewBranch',
  'openPullRequest',
  'treeWithChanges',
  'mergePullRequest',
]);
export interface SentMutation {
  method: string;
  acknowledged: boolean;
}
export function leaseBound(
  gh: RepositoryService,
  signal: AbortSignal,
  sent: SentMutation[] = [],
): RepositoryService {
  return new Proxy(gh, {
    get(target, prop, receiver) {
      const v: unknown = Reflect.get(target, prop, receiver);
      if (typeof v !== 'function' || prop === 'capabilities') return v;
      const fn = v as (...a: unknown[]) => unknown;
      return (...args: unknown[]) => {
        if (signal.aborted) {
          const reason: unknown = signal.reason;
          return Promise.reject(
            reason instanceof Error ? reason : new Error('the job lost its lease'),
          );
        }
        if (!PROVIDER_MUTATIONS.has(String(prop))) return fn.apply(target, args);
        const m: SentMutation = { method: String(prop), acknowledged: false };
        sent.push(m);
        return Promise.resolve(fn.apply(target, args)).then((r) => {
          m.acknowledged = true;
          return r;
        });
      };
    },
  });
}

/** Provider errors: transient ones may be retried by the platform, permanent ones fail the step. */
function providerFailure(e: unknown): never {
  if (e instanceof ProviderError) throw new PoolJobError('ProviderError', e.message, e.transient);
  throw e;
}

export function createPoolActivities(deps: PoolDeps) {
  // workspaceDir validates the run id; a configured root only moves the directory.
  const dirOf = (runId: string) =>
    deps.workspaceRoot
      ? path.join(deps.workspaceRoot, path.basename(workspaceDir(runId)))
      : workspaceDir(runId);
  const ownTenant = (tenantId: string) => {
    if (tenantId !== deps.tenantId)
      throw new PoolJobError(
        'PoolTenantMismatch',
        'this private worker pool serves another organization',
      );
  };

  const repo = (
    r: PoolRepo,
    signal?: AbortSignal,
    sent?: SentMutation[],
  ): { gh: RepositoryService; token: string } => {
    ownTenant(r.tenantId);
    try {
      // The repository token is the customer's own, held in this pool's environment.
      const token = resolveTenantEnvSecret(r.credentialRef, r.tenantId);
      const gh = deps.repoFor ? deps.repoFor(token) : new GitHubRepositoryService(token);
      return { gh: signal ? leaseBound(gh, signal, sent) : gh, token };
    } catch (e) {
      if (e instanceof SecretUnavailable)
        throw new PoolJobError(
          'SecretUnavailable',
          `${e.message} (the private worker resolves repository credentials from its own environment)`,
        );
      throw e;
    }
  };

  const runners = new Set<TestRunner>(deps.testRunners ?? ['node_test']);
  /** The profile's runner in the sandbox; null when this pool does not offer it (nothing runs). */
  const sandbox = (
    dir: string,
    p: TestProfileSnapshot,
    signal?: AbortSignal,
  ): Promise<PoolSandboxResult | null> => {
    if (!runners.has(p.runner)) return Promise.resolve(null);
    return runTestRunner(dir, p, signal).catch((e: unknown) => {
      if (e instanceof SandboxAborted)
        deps.log.warn({ container: e.container }, 'sandbox stopped and removed: the lease ended');
      throw e;
    });
  };

  return {
    /** ADR-0118: a baseline check of a repository's test profile (no model call, no publish). */
    poolBaselineTests: (raw: unknown, signal?: AbortSignal) =>
      poolBaselineTests(raw, {
        repo: (r) => repo(r, signal),
        offers: (r) => runners.has(r),
        sandbox: (dir, p) => sandbox(dir, p, signal),
        invalid: (m) => new PoolJobError('PoolInputInvalid', m),
        provider: providerFailure,
        notReady: (m) => new PoolJobError('RepositoryNotReady', m),
      }),

    /**
     * ADR-0143: one tool-free planning call of a plan draft on the pool's own models; provider
     * failures are returned as data, as for a run's model step.
     */
    poolPlanCall: (raw: unknown, signal: AbortSignal) =>
      poolPlanCall(raw, signal, {
        ownTenant,
        adapterFor: (route, tenantId, endpoint) => deps.modelFor(route, { tenantId, endpoint }),
        allowance: (platform) => poolOutputAllowance(platform, deps.maxOutputTokens) ?? platform,
        invalid: (m) => new PoolJobError('PoolInputInvalid', m),
      }),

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
        const maxOutputTokens = poolOutputAllowance(input.maxOutputTokens, deps.maxOutputTokens);
        const res = await adapter.chat({
          messages: input.messages,
          tools: input.tools,
          timeoutMs: 150_000,
          signal,
          ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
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
            ...(res.finishReason ? { finishReason: res.finishReason } : {}),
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
    async poolPrepareWorkspace(raw: unknown, signal?: AbortSignal): Promise<PoolPrepared> {
      const input = parsed(PoolPrepareInput, raw);
      const { gh } = repo(input.repo, signal);
      const info = await gh.getRepository(input.repo.owner, input.repo.name).catch(providerFailure);
      // ADR-0074: a continuing rework starts at the reviewed head, only while the pull request
      // is still open there (checked with the pool's own token).
      const c = input.baseSha === null ? (input.continuation ?? null) : null;
      if (c) {
        const pr = await gh
          .getPullRequest(input.repo.owner, input.repo.name, c.number)
          .catch(providerFailure);
        if (pr.state !== 'open')
          throw new PoolJobError(
            'RepositoryNotReady',
            `pull request #${c.number} is ${pr.state}; a rework continues only from an open pull request`,
          );
        if (pr.headSha !== c.headSha)
          throw new PoolJobError(
            'RepositoryNotReady',
            `pull request #${c.number} moved from the reviewed head ${c.headSha.slice(0, 12)} to ${pr.headSha.slice(0, 12)}`,
          );
      }
      const baseSha = input.baseSha ?? c?.headSha ?? info.headSha;
      const tar = await gh
        .downloadTarball(input.repo.owner, input.repo.name, baseSha)
        .catch(providerFailure);
      const dir = dirOf(input.repo.runId);
      try {
        // ADR-0127: rebuilt in a fresh directory, exposed only once complete.
        await materialize(dir, baseSha, tar, input.writes);
        await cacheTarball(dir, baseSha, tar);
      } catch (e) {
        if (e instanceof WorkspacePathError)
          throw new PoolJobError('RepositoryNotReady', e.message);
        throw e;
      }
      const files = await countFiles(dir);
      return {
        baseSha,
        defaultBranch: info.defaultBranch,
        files,
        tarballSha256: sha(tar),
      };
    },

    /** Workspace tools and sandboxed tests in the pool's working copy. */
    async poolWorkspaceTool(raw: unknown, signal?: AbortSignal): Promise<PoolWorkspaceToolResult> {
      const input = parsed(PoolWorkspaceToolInput, raw);
      ownTenant(input.repo.tenantId);
      const dir = dirOf(input.repo.runId);
      const state = input.workspaceState;
      // ADR-0132: a recovery job rebuilds the lost copy here, on the worker that runs the
      // operation, from the pinned base and the verified records, and runs it only when the
      // rebuilt copy holds exactly the committed state.
      if (input.recovery) {
        const rec = input.recovery;
        if (!state)
          throw new PoolJobError(
            'PoolInputInvalid',
            'invalid pool job input: recovery: needs the committed workspace state',
          );
        if (!(await workingCopyCurrent(dir, state))) {
          const { gh } = repo(input.repo, signal);
          let tar = await cachedTarball(dir, rec.baseSha, rec.tarballSha256);
          if (!tar) {
            tar = await gh
              .downloadTarball(input.repo.owner, input.repo.name, rec.baseSha)
              .catch(providerFailure);
            if (sha(tar) !== rec.tarballSha256)
              throw new PoolJobError(
                'RepositoryNotReady',
                `the archive of ${rec.baseSha.slice(0, 12)} does not match the one the run was prepared from`,
              );
          }
          let rebuilt: string;
          try {
            // ADR-0159: a compact rebuild (the latest content of each changed path) is verified
            // against its manifest, the pinned base and the committed state before anything is
            // built, and its directory is checked before it is marked current.
            if (rec.manifest && rec.files) {
              if (rec.manifest.baseSha !== rec.baseSha || rec.manifest.state !== state)
                throw new PoolJobError(
                  'PoolInputInvalid',
                  "invalid pool job input: recovery.manifest: not for the run's base and committed state",
                );
              rebuilt = await materializeCompact(dir, tar, rec.manifest, rec.files);
            } else rebuilt = await materialize(dir, rec.baseSha, tar, rec.writes ?? []);
            await cacheTarball(dir, rec.baseSha, tar);
          } catch (e) {
            if (e instanceof WorkspacePathError)
              throw new PoolJobError('RepositoryNotReady', e.message);
            throw e;
          }
          if (rebuilt !== state) {
            // Never left looking current: the next job rebuilds again.
            await forgetWorkingCopy(dir);
            throw new PoolJobError(
              'RepositoryNotReady',
              "the rebuilt working copy does not hold the run's committed state",
            );
          }
          deps.log.info(
            {
              runId: input.repo.runId,
              seq: rec.operation.seq,
              ...(rec.manifest
                ? { files: rec.manifest.files.length, writes: rec.manifest.history.length }
                : { writes: rec.writes?.length ?? 0 }),
            },
            'pool rebuilt the working copy for the pending operation',
          );
        }
      }
      // ADR-0127: only a copy holding exactly the run's committed state is used; anything
      // uncertain is reported lost and rebuilt from the run's records.
      if (state ? !(await workingCopyCurrent(dir, state)) : !(await exists(dir)))
        return { status: 'lost' };
      const args = input.arguments;
      try {
        switch (input.name) {
          case 'workspace_list': {
            if (!state) {
              // A platform from before ADR-0127 accepts only the first page, without continuation.
              const all = await listFiles(
                dir,
                typeof args.path === 'string' && args.path !== '' ? args.path : '.',
              );
              return { status: 'listed', files: all.slice(0, LIST_PAGE_SIZE) };
            }
            const page = await listingPage(dir, { runId: input.repo.runId, state }, args);
            return {
              status: 'listed',
              files: page.files,
              total: page.total,
              next: page.nextCursor,
            };
          }
          case 'workspace_read':
            if (input.readWindow) {
              // ADR-0136: one bounded page, its continuation bound to the committed state.
              if (!state)
                return { status: 'error', message: 'a bounded read needs the committed state' };
              // ADR-0151: with `readRevision`, the page names the file's revision too.
              const w = await readWindow(
                dir,
                args.path,
                { runId: input.repo.runId, state },
                input.readRevision ? { ...input.readWindow, revision: true } : input.readWindow,
              );
              return {
                status: 'read_window',
                path: w.path,
                content: w.content,
                start: w.start,
                end: w.end,
                size: w.size,
                complete: w.complete,
                next: w.nextCursor,
                ...(input.readRevision ? { revision: w.revision ?? null } : {}),
              };
            }
            return {
              status: 'read',
              path: String(args.path),
              content: await readText(dir, args.path),
            };
          case 'workspace_write': {
            // ADR-0159: a guarded write's precondition is checked against the committed copy
            // before anything is pending or written; a refusal changes nothing.
            if (input.writeGuard && !state)
              return { status: 'error', message: 'a guarded write needs the committed state' };
            const guarded = input.writeGuard
              ? await checkGuardedWrite(dir, args.path, args.content, input.writeGuard)
              : null;
            // ADR-0127: pending until the platform records it (the next job's state says so).
            if (state) await beginWrite(dir, args.path, args.content);
            const written = await writeText(dir, args.path, args.content);
            return guarded
              ? { status: 'written', path: written, created: guarded.created }
              : { status: 'written', path: written };
          }
          case 'workspace_edit': {
            // ADR-0147: checked against the file's revision and text (and the platform's bound
            // for the run's publication and rebuild) before anything is written; pending until
            // the platform records the edited content.
            if (!state || !input.edit)
              return {
                status: 'error',
                message: 'an edit needs the committed state and its bound',
              };
            const e = await editFile(dir, args.path, editRequest(args), {
              maxSerializedBytes: input.edit.maxSerializedBytes,
            });
            await beginWrite(dir, e.path, e.content);
            const written = await writeText(dir, e.path, e.content);
            return { status: 'edited', path: written, content: e.content, sha256: e.sha256 };
          }
          case 'workspace_delete': {
            // ADR-0164: checked against the committed copy's revision of the file before
            // anything is pending or removed; pending until the platform records the deletion.
            if (!state) return { status: 'error', message: 'a deletion needs the committed state' };
            const d = await checkDelete(dir, args.path, args);
            await beginDelete(dir, d.path);
            await removeFile(dir, d.path);
            return { status: 'deleted', path: d.path, previous: d.previous };
          }
          case 'workspace_search': {
            // ADR-0151: one bounded page of a literal search, bound to the committed state.
            if (!state) return { status: 'error', message: 'a search needs the committed state' };
            const page = await searchWorkspace(dir, searchRequest(args), {
              runId: input.repo.runId,
              state,
            });
            return {
              status: 'searched',
              path: page.path,
              matches: page.matches,
              filesScanned: page.filesScanned,
              bytesScanned: page.bytesScanned,
              binaryFiles: page.binaryFiles,
              exhaustive: page.exhaustive,
              next: page.nextCursor,
            };
          }
          case 'workspace_children': {
            // ADR-0156: one page of a directory's immediate entries, bound to the committed state.
            if (!state)
              return { status: 'error', message: "a directory's entries need the committed state" };
            const page = await childrenPage(dir, childrenRequest(args), {
              runId: input.repo.runId,
              state,
            });
            return {
              status: 'children',
              path: page.path,
              entries: page.entries,
              next: page.nextCursor,
            };
          }
          case 'run_tests': {
            const p = input.testProfile ?? DEFAULT_TEST_PROFILE;
            const r = await sandbox(dir, p, signal);
            return r
              ? { status: 'tested', sandbox: r }
              : { status: 'unsupported', runner: p.runner };
          }
        }
      } catch (e) {
        if (e instanceof WorkspacePathError) return { status: 'error', message: e.message };
        if (e instanceof Error && 'code' in e && (e as { code?: string }).code === 'ENOENT')
          return { status: 'error', message: 'no such file' };
        throw e;
      }
    },

    /**
     * Verifies in the sandbox, commits the changed files on the run branch and opens (or
     * recovers) the pull request with the pool's own token. ADR-0122: whatever an earlier attempt
     * left on the branch or as a pull request is verified against the tested tree first (a
     * mismatch is returned as a conflict, nothing is overwritten or opened), and with `repair` a
     * repairable test failure is returned without publishing.
     */
    async poolPublish(raw: unknown, signal?: AbortSignal): Promise<PoolPublished> {
      const input = parsed(PoolPublishInput, raw);
      const dir = dirOf(input.repo.runId);
      ownTenant(input.repo.tenantId);
      // ADR-0155: no provider call starts after the lease ends; a mutation sent without an
      // acknowledgement stays uncertain and is reconciled by the next attempt's verified
      // recovery (ADR-0122) against the exact tested revision, never assumed either way.
      const sent: SentMutation[] = [];
      if (signal) trackMutations(signal, sent); // ADR-0162: named in the worker's stop report
      const { gh, token } = repo(input.repo, signal, sent);
      signal?.addEventListener(
        'abort',
        () => {
          if (sent.length > 0)
            deps.log.warn(
              { runId: input.repo.runId, branch: input.branch, sent },
              'the lease ended after provider mutations were sent; the next attempt verifies them',
            );
        },
        { once: true },
      );
      let files: FileOp[] = [];
      // ADR-0164: the tree changes (writes, and deletions of paths the base holds).
      let changes: FileOp[];
      let deleted: PublishedDeletion[] = [];
      let carriesDeletion = false;
      let tests: PoolSandboxResult | null;
      if (input.files) {
        // ADR-0127: the platform's verified records are the publication; they are tested in a
        // clean copy of the base commit (never the working copy) and published as they are.
        files = input.files;
        const listed = files.map((f) => f.path);
        if (
          new Set(listed).size !== listed.length ||
          listed.length !== input.paths.length ||
          listed.some((p, i) => p !== input.paths[i])
        )
          throw new PoolJobError(
            'PoolInputInvalid',
            'invalid pool job input: files: do not match paths',
          );
        const tar =
          (await cachedTarball(dir, input.baseSha)) ??
          (await gh
            .downloadTarball(input.repo.owner, input.repo.name, input.baseSha)
            .catch(providerFailure));
        let clean;
        carriesDeletion = files.some((f) => f.content === null);
        try {
          clean = await cleanCopy(dir, input.baseSha, tar, files);
          changes = clean.changes;
          deleted = clean.deleted;
        } catch (e) {
          if (e instanceof WorkspacePathError)
            throw new PoolJobError('RepositoryNotReady', e.message);
          throw e;
        }
        // ADR-0179: the run must change the repository and these files change nothing against
        // the base: nothing is tested or written (the tarball read above is the only provider
        // call).
        if (input.requireChange === true && !holdsNetChange(clean)) {
          await clean.remove();
          deps.log.info(
            { runId: input.repo.runId },
            'pool publication unchanged: the final files hold no change against the base',
          );
          return { status: 'unchanged', revision: workspaceRevision(input.baseSha, files) };
        }
        try {
          tests = await sandbox(clean.dir, input.testProfile, signal);
        } finally {
          await clean.remove();
        }
      } else {
        // A platform from before ADR-0127: the paths, read from the working copy.
        if (!(await exists(dir))) return { status: 'lost' };
        for (const path of input.paths) files.push({ path, content: await readText(dir, path) });
        changes = files;
        tests = await sandbox(dir, input.testProfile, signal);
      }
      // Tests ran under the lease; publication starts only if it still holds.
      signal?.throwIfAborted();
      const revision = workspaceRevision(input.baseSha, files);
      const log = tests
        ? testLog(tests, input.testProfile.runner)
        : unsupportedLog(input.testProfile.runner);
      const report = testReport(input.testProfile, tests, sha(Buffer.from(log, 'utf8')));
      const testRunner = input.testProfile.runner;
      // ADR-0164: a publication that carried a deletion says which deletions it made.
      const del = carriesDeletion ? { deleted } : {};
      if (input.repair === true && tests && repairableFailure(report, tests))
        return { status: 'repair', sandbox: tests, testRunner, revision, ...del };
      // ADR-0169: the founder's choice: a report that did not pass ends here, before any
      // repository write (the tarball read above is the only provider call).
      if (input.onlyIfGreen === true && !report.passed) {
        deps.log.info(
          { runId: input.repo.runId, outcome: report.outcome },
          'pool publication withheld: the final tests did not pass',
        );
        return { status: 'withheld', sandbox: tests, testRunner, revision, ...del };
      }
      const text = pullRequestText({
        runId: input.repo.runId,
        taskTitle: input.taskTitle,
        paths: carriesDeletion ? writtenFiles(files).map((f) => f.path) : input.paths,
        report,
        continuation: input.continuation,
        ...(carriesDeletion ? { deleted } : {}),
      });
      const { owner, name } = input.repo;
      const published = await publishVerified(gh, owner, name, {
        branch: input.branch,
        baseSha: input.baseSha,
        base: input.defaultBranch,
        commitMessage: text.commitMessage,
        changes,
        title: text.title,
        body: redact(text.body, [token]),
        // ADR-0074: anything but a passing suite stays a draft.
        draft: !report.passed,
      }).catch(providerFailure);
      if (published.status === 'conflict') {
        const { kind, branch, expected, observed } = published.conflict;
        deps.log.warn({ runId: input.repo.runId, kind }, 'pool publication conflict');
        return {
          status: 'conflict',
          sandbox: tests,
          testRunner,
          revision,
          ...del,
          conflict: { kind, branch, expected, observed },
        };
      }
      const { commit, pr, recovered } = published;
      deps.log.info(
        { runId: input.repo.runId, pr: pr.number, recovered },
        'pool published changes',
      );
      return {
        status: 'published',
        sandbox: tests,
        testRunner,
        draft: !report.passed,
        commitSha: commit.sha,
        treeSha: commit.treeSha,
        revision,
        recovered,
        ...del,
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
      return (i, s) => activities.poolPrepareWorkspace(i, s);
    case 'workspace_tool':
    case 'run_tests':
      return (i, s) => activities.poolWorkspaceTool(i, s);
    case 'publish':
      return (i, s) => activities.poolPublish(i, s);
    case 'baseline_tests':
      return (i, s) => activities.poolBaselineTests(i, s);
    case 'plan_step':
      return (i, s) => activities.poolPlanCall(i, s);
  }
}
