import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { Context } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import { sql, type Transaction } from 'kysely';
import { EnvelopeRejected, verifyEnvelope, type WorkEnvelope } from '@aicos/agent-runtime';
import { withRunTx, type DB } from '@aicos/database';
import {
  POOL_JOB_MAX_BYTES,
  POOL_JOB_PICKUP_SECONDS,
  poolOnline,
  testProfileOf,
  TEST_RUNNER_SPECS,
  type TestProfileSnapshot,
} from '@aicos/domain';
import {
  GitHubRepositoryService,
  ProviderError,
  redact,
  SecretUnavailable,
} from '@aicos/integrations';
import type { Deps } from './activities.js';
import { runTestRunner } from './sandbox.js';
import { testLog, testReport, unsupportedLog, type PoolSandboxResult } from './pool-contract.js';
import { PoolBaselineResult, type PoolBaselineInput } from './pool-baseline.js';
import { resolveInTx } from './vault.js';
import { extractTarball, workspaceDir, WorkspacePathError } from './workspace.js';

/**
 * Baseline checks on the platform side (ADR-0118). The worker is bound to one check by its signed
 * envelope (`app.run_id` = the check's id), so RLS shows it that check, its connection, its
 * company's secrets and its pool, and nothing of any run. It downloads exactly the commit the
 * check pinned, runs exactly the profile the database snapshotted in the pinned image (the
 * platform sandbox, or the employee's pool through a `baseline_tests` pool job), parses the
 * output with the same report code as pre-publication, and records the report and the log on the
 * check. It calls no model, opens no pull request and writes no run, transition or evidence.
 */
type Trx = Transaction<DB>;
export type BaselineOutcome = 'completed' | 'failed' | 'already-finished';

const sha = (b: Uint8Array | string) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const fail = (message: string, type = 'BaselineCheckFailed') =>
  ApplicationFailure.nonRetryable(message, type);

function envelope(token: string, key: string): WorkEnvelope {
  try {
    return verifyEnvelope(token, key);
  } catch (e) {
    if (e instanceof EnvelopeRejected)
      throw fail(`work envelope rejected: ${e.message}`, 'EnvelopeRejected');
    throw e;
  }
}

async function checkRow(trx: Trx, env: WorkEnvelope) {
  const c = await trx
    .selectFrom('repository_baseline_checks')
    .selectAll()
    .where('id', '=', env.runId)
    .executeTakeFirst();
  if (!c) throw fail('the baseline check was not found', 'CheckNotFound');
  return c;
}
type CheckRow = Awaited<ReturnType<typeof checkRow>>;

export function createBaselineActivities(deps: Deps) {
  const { db, envelopeKey } = deps;
  const pickupSeconds = deps.poolPickupSeconds ?? POOL_JOB_PICKUP_SECONDS;

  /** Records the report and log once; a check that already ended keeps what it recorded. */
  async function complete(
    env: WorkEnvelope,
    profile: TestProfileSnapshot,
    sandbox: PoolSandboxResult | null,
  ): Promise<BaselineOutcome> {
    const log = sandbox ? testLog(sandbox, profile.runner) : unsupportedLog(profile.runner);
    const logSha = sha(Buffer.from(log, 'utf8'));
    const report = testReport(profile, sandbox, logSha);
    const r = await withRunTx(db, env, (trx) =>
      trx
        .updateTable('repository_baseline_checks')
        .set({
          status: 'completed',
          report: JSON.stringify(report),
          log,
          log_sha256: logSha,
          finished_at: new Date(),
        })
        .where('id', '=', env.runId)
        .where('status', '=', 'running')
        .executeTakeFirst(),
    );
    return r.numUpdatedRows > 0n ? 'completed' : 'already-finished';
  }

  /** The platform sandbox: the pinned commit with the connection's credential, then the suite. */
  async function onPlatform(env: WorkEnvelope, c: CheckRow, profile: TestProfileSnapshot) {
    const { gh, token } = await withRunTx(db, env, async (trx) => {
      const conn = await trx
        .selectFrom('connections')
        .select(['status', 'credential_ref', 'company_id'])
        .where('id', '=', c.connection_id)
        .executeTakeFirst();
      if (!conn || conn.status !== 'active' || !conn.credential_ref)
        throw fail(`${c.owner_name}/${c.repo_name} has no active GitHub connection any more`);
      try {
        const token = await resolveInTx(
          trx,
          { db, keyring: deps.secretKeyring ?? null, log: deps.log },
          conn.credential_ref,
          env.tenantId,
          conn.company_id,
        );
        return {
          gh: deps.repoFor ? deps.repoFor(token) : new GitHubRepositoryService(token),
          token,
        };
      } catch (e) {
        if (e instanceof SecretUnavailable) throw fail(e.message, 'SecretUnavailable');
        throw e;
      }
    });
    const dir = workspaceDir(env.runId);
    try {
      let tar: Uint8Array;
      try {
        tar = await gh.downloadTarball(c.owner_name, c.repo_name, c.commit_sha);
      } catch (e) {
        if (e instanceof ProviderError)
          throw fail(
            redact(`GitHub refused the download of ${c.commit_sha.slice(0, 12)}: ${e.message}`, [
              token,
            ]),
            'ProviderError',
          );
        throw e;
      }
      await rm(dir, { recursive: true, force: true });
      try {
        await extractTarball(dir, tar);
      } catch (e) {
        if (e instanceof WorkspacePathError) throw fail(e.message, 'RepositoryNotReady');
        throw e;
      }
      return await runTestRunner(dir, profile);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * The employee's private pool: one `baseline_tests` job in the check's scope, followed like a
   * run's pool job (re-queued when a lease runs out, expired after the third, pool_offline when
   * nobody leases it in time, cancelled on any other exit). The answer is re-validated here.
   */
  async function onPool(env: WorkEnvelope, c: CheckRow, profile: TestProfileSnapshot) {
    const activity = Context.current();
    const poolId = c.worker_pool_id;
    if (!poolId) throw fail('the check names no private worker pool', 'PoolUnavailable');
    const jobId = await withRunTx(db, env, async (trx) => {
      const conn = await trx
        .selectFrom('connections')
        .select(['status', 'credential_ref'])
        .where('id', '=', c.connection_id)
        .executeTakeFirst();
      if (!conn || conn.status !== 'active' || !conn.credential_ref)
        throw fail(`${c.owner_name}/${c.repo_name} has no active GitHub connection any more`);
      await assertPool(trx, poolId);
      const input: PoolBaselineInput = {
        repo: {
          tenantId: env.tenantId,
          runId: env.runId,
          owner: c.owner_name,
          name: c.repo_name,
          credentialRef: conn.credential_ref,
        },
        commitSha: c.commit_sha,
        testProfile: {
          runner: profile.runner,
          version: profile.version,
          timeoutSeconds: profile.timeoutSeconds,
        },
      };
      const body = JSON.stringify(input);
      if (Buffer.byteLength(body) > POOL_JOB_MAX_BYTES)
        throw fail('the pool job input is too large', 'PoolJobTooLarge');
      await trx
        .updateTable('pool_jobs')
        .set({ status: 'cancelled', lease_expires_at: null, finished_at: new Date() })
        .where('baseline_check_id', '=', env.runId)
        .where('status', 'in', ['queued', 'leased'])
        .execute();
      const row = await trx
        .insertInto('pool_jobs')
        .values({
          tenant_id: env.tenantId,
          company_id: c.company_id,
          pool_id: poolId,
          baseline_check_id: env.runId,
          seq: 0,
          kind: 'baseline_tests',
          input: body,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return row.id;
    });
    let open = true;
    let queuedSince = Date.now();
    try {
      for (;;) {
        activity.heartbeat();
        const job = await withRunTx(db, env, async (trx) => {
          await sql`UPDATE pool_jobs SET status = 'expired', lease_expires_at = NULL,
                      finished_at = now(), error_type = 'PoolJobExpired',
                      error_message = 'the private worker pool leased the job 3 times without returning a result'
                    WHERE id = ${jobId} AND status = 'leased' AND lease_expires_at <= now()
                      AND attempts >= 3`.execute(trx);
          await sql`UPDATE pool_jobs SET status = 'expired', lease_expires_at = NULL,
                      finished_at = now(), error_type = 'BaselineCheckDeadlinePassed',
                      error_message = 'the check''s time limit ended before the private worker pool finished it'
                    WHERE id = ${jobId} AND deadline_at <= clock_timestamp()
                      AND (status = 'queued' OR (status = 'leased' AND lease_expires_at <= now()))`.execute(
            trx,
          );
          await sql`UPDATE pool_jobs SET status = 'queued', lease_expires_at = NULL
                    WHERE id = ${jobId} AND status = 'leased' AND lease_expires_at <= now()
                      AND attempts < 3`.execute(trx);
          const row = await trx
            .selectFrom('pool_jobs')
            .select(['status', 'result', 'error_message'])
            .where('id', '=', jobId)
            .executeTakeFirstOrThrow();
          if (row.status === 'queued' || row.status === 'leased') await assertPool(trx, poolId);
          return row;
        });
        if (job.status === 'completed') {
          open = false;
          const r = PoolBaselineResult.safeParse(job.result);
          if (!r.success)
            throw fail(
              'the private worker pool returned an invalid baseline result',
              'PoolInvalid',
            );
          // A pool answering for another runner than the check's is refused.
          if (r.data.status === 'unsupported' && r.data.runner !== profile.runner)
            throw fail('the private worker pool answered for another test runner', 'PoolInvalid');
          return r.data.status === 'tested' ? r.data.sandbox : null;
        }
        if (job.status !== 'queued' && job.status !== 'leased') {
          open = false;
          throw fail(
            `the private worker pool did not run the check (${job.status}): ${job.error_message ?? 'no reason given'}`,
            'PoolJobFailed',
          );
        }
        if (job.status === 'leased') queuedSince = Date.now();
        else if (Date.now() - queuedSince > pickupSeconds * 1000)
          throw fail(
            `pool_offline: no private worker of the pool leased the check within ${pickupSeconds} seconds`,
            'PoolOffline',
          );
        await activity.sleep(500);
      }
    } finally {
      if (open)
        await withRunTx(db, env, (trx) =>
          trx
            .updateTable('pool_jobs')
            .set({ status: 'cancelled', lease_expires_at: null, finished_at: new Date() })
            .where('id', '=', jobId)
            .where('status', 'in', ['queued', 'leased'])
            .execute(),
        ).catch((e: unknown) =>
          deps.log.warn({ err: e, checkId: env.runId }, 'open baseline pool job not cancelled'),
        );
    }
  }

  async function assertPool(trx: Trx, poolId: string) {
    if (deps.poolsEnabled === false)
      throw fail('private worker pools are disabled on this deployment', 'PoolUnavailable');
    const pool = await trx
      .selectFrom('worker_pools')
      .select(['status', 'last_seen_at'])
      .where('id', '=', poolId)
      .executeTakeFirst();
    if (!pool || pool.status !== 'active')
      throw fail('the private worker pool was revoked', 'PoolUnavailable');
    if (!poolOnline(pool.last_seen_at, new Date()))
      throw fail('pool_offline: the private worker pool has not been seen recently', 'PoolOffline');
  }

  return {
    async runBaselineCheck(token: string): Promise<BaselineOutcome> {
      const env = envelope(token, envelopeKey);
      const c = await withRunTx(db, env, async (trx) => {
        const c = await checkRow(trx, env);
        if (c.status === 'queued')
          await trx
            .updateTable('repository_baseline_checks')
            .set({ status: 'running', started_at: new Date() })
            .where('id', '=', env.runId)
            .where('status', '=', 'queued')
            .execute();
        return c;
      });
      if (c.status === 'completed' || c.status === 'failed') return 'already-finished';
      const profile = testProfileOf(c.test_profile);
      // The image is part of the check's inputs: a worker build with another image refuses it.
      if (TEST_RUNNER_SPECS[profile.runner].image !== c.runner_image)
        throw fail(
          `this worker runs ${profile.runner} in another image than the check pinned (${c.runner_image})`,
        );
      const sandbox =
        c.execution === 'pool' ? await onPool(env, c, profile) : await onPlatform(env, c, profile);
      return complete(env, profile, sandbox);
    },

    /** The check ends failed with the reason, unless it already ended. */
    async failBaselineCheck(token: string, reason: string): Promise<BaselineOutcome> {
      const env = envelope(token, envelopeKey);
      const r = await withRunTx(db, env, (trx) =>
        trx
          .updateTable('repository_baseline_checks')
          .set({
            status: 'failed',
            failure_reason: reason.slice(0, 1000) || 'the check failed',
            finished_at: new Date(),
          })
          .where('id', '=', env.runId)
          .where('status', 'in', ['queued', 'running'])
          .executeTakeFirst(),
      );
      return r.numUpdatedRows > 0n ? 'failed' : 'already-finished';
    },
  };
}

export type BaselineActivities = ReturnType<typeof createBaselineActivities>;
