import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { z } from 'zod';
import { TEST_RUNNERS, type TestProfileSnapshot, type TestRunner } from '@aicos/domain';
import { ProviderError, type RepositoryService } from '@aicos/integrations';
import {
  firstIssue,
  PoolRepo,
  PoolSandboxResult,
  PoolTestProfile,
  type PoolSandboxResult as SandboxResult,
} from './pool-contract.js';
import { extractTarball, workspaceDir, WorkspacePathError } from './workspace.js';

/**
 * Baseline checks on a private pool (ADR-0118): the pool downloads the pinned commit with its own
 * token, runs the check's test profile in its sandbox when it offers the runner, and returns the
 * raw sandbox output for the platform to parse. No model is called and nothing is published.
 * `repo.runId` is the check's id (the pool's working copy is named after it and removed after).
 */
const Sha = z.string().regex(/^[0-9a-f]{40}$/);

export const PoolBaselineInput = z
  .object({ repo: PoolRepo, commitSha: Sha, testProfile: PoolTestProfile })
  .strict();
export type PoolBaselineInput = z.infer<typeof PoolBaselineInput>;

export const PoolBaselineResult = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('tested'),
      sandbox: PoolSandboxResult,
      tarballSha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    })
    .strict(),
  /** The pool does not offer the profile's runner (PRIVATE_POOL_TEST_RUNNERS): nothing ran. */
  z.object({ status: z.literal('unsupported'), runner: z.enum(TEST_RUNNERS) }).strict(),
]);
export type PoolBaselineResult = z.infer<typeof PoolBaselineResult>;

/** The pieces of the pool's own activities a baseline check uses (pool.ts). */
export interface PoolBaselineTools {
  /** The pool's repository adapter with its own token; refuses another tenant's work. */
  repo(r: PoolRepo): { gh: RepositoryService; token: string };
  /** Whether this pool offers the runner (PRIVATE_POOL_TEST_RUNNERS). */
  offers(runner: TestRunner): boolean;
  /** The profile's runner in the sandbox, or null when this pool does not offer it. */
  sandbox(dir: string, p: TestProfileSnapshot): Promise<SandboxResult | null>;
  /** Input and provider failures as the pool reports them. */
  invalid(message: string): Error;
  provider(e: unknown): never;
  notReady(message: string): Error;
}

export async function poolBaselineTests(
  raw: unknown,
  tools: PoolBaselineTools,
): Promise<PoolBaselineResult> {
  const parsed = PoolBaselineInput.safeParse(raw);
  if (!parsed.success) throw tools.invalid(`invalid pool job input: ${firstIssue(parsed.error)}`);
  const input = parsed.data;
  const { gh } = tools.repo(input.repo);
  // Nothing is downloaded for a runner this pool cannot run.
  if (!tools.offers(input.testProfile.runner))
    return { status: 'unsupported', runner: input.testProfile.runner };
  const dir = workspaceDir(input.repo.runId);
  try {
    const tar = await gh
      .downloadTarball(input.repo.owner, input.repo.name, input.commitSha)
      .catch((e: unknown) => (e instanceof ProviderError ? tools.provider(e) : Promise.reject(e)));
    await rm(dir, { recursive: true, force: true });
    try {
      await extractTarball(dir, tar);
    } catch (e) {
      if (e instanceof WorkspacePathError) throw tools.notReady(e.message);
      throw e;
    }
    const r = await tools.sandbox(dir, input.testProfile);
    if (!r) return { status: 'unsupported', runner: input.testProfile.runner };
    return {
      status: 'tested',
      sandbox: r,
      tarballSha256: `sha256:${createHash('sha256').update(tar).digest('hex')}`,
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
