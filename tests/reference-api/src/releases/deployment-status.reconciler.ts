import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { Logger } from 'pino';
import { can } from '@aicos/authz';
import { DomainError } from '@aicos/domain';
import { withServiceTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB, LOGGER } from '../tokens.js';
import { ReleasesService } from './releases.service.js';

export interface DeploymentStatusPass {
  claimed: number;
  /** GitHub reported a terminal state and the deployment finished now. */
  finished: number;
  /** GitHub reported no terminal state (or no status at all): still in progress. */
  pending: number;
  /** Someone (a person's refresh, another process) finished it first. */
  alreadyFinished: number;
  /** The read failed; retried after a growing back-off. */
  failed: number;
  /** The claim was no longer ours. */
  skipped: number;
}

type Result = 'in_progress' | 'finished' | 'already_finished' | 'failed';

/** Reads claimed per pass, and how long a claim protects a read from other processes. */
const BATCH = 20;
const LEASE_SECONDS = 120;
/** An in-progress deployment is read again this long after a read that found it unfinished. */
export const CATCH_UP_SECONDS = 120;
/** Catch-up covers deployments started within this window; prompted reads have no window. */
const WINDOW_SECONDS = 7 * 86_400;
/** After a failed read: 1 minute, doubling per consecutive failure, at most an hour. */
export const failureBackoffSeconds = (failures: number): number =>
  Math.min(60 * 2 ** Math.max(0, failures - 1), 3600);

/**
 * Finishes GitHub deployments without a person pressing Refresh (ADR-0089). A signature-verified
 * `deployment_status` delivery marks the matching in-progress deployment due
 * (auth.flag_deployment_status); a bounded catch-up makes every in-progress GitHub deployment of
 * the last week due every CATCH_UP_SECONDS, so a dropped delivery is recovered. Each pass leases
 * due reads across tenants (auth.claim_deployment_status_reads, FOR UPDATE SKIP LOCKED: safe in
 * every API process) and, as the tenant's service principal, runs the same refresh a person runs
 * (`ReleasesService.refresh`): it reads GitHub, then finishes the deployment through the one
 * locked finish path only when GitHub reports success or failure. A delivery is only a prompt —
 * its own state is never trusted, it never creates a deployment and never authorizes a
 * promotion. The last read, its trigger and any retryable failure are recorded for the trace.
 */
@Injectable()
export class DeploymentStatusReconciler {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(ReleasesService) private readonly releases: ReleasesService,
    @Inject(LOGGER) private readonly log: Logger,
  ) {}

  async runOnce(): Promise<DeploymentStatusPass> {
    const pass: DeploymentStatusPass = {
      claimed: 0,
      finished: 0,
      pending: 0,
      alreadyFinished: 0,
      failed: 0,
      skipped: 0,
    };
    if (!can('service', 'integration.reconcile')) return pass;
    const claims = await sql<{
      tenant_id: string;
      company_id: string;
      deployment_id: string;
      claim_token: string;
      prompted: boolean;
    }>`SELECT * FROM auth.claim_deployment_status_reads(${BATCH}::integer, ${LEASE_SECONDS}::integer, ${WINDOW_SECONDS}::integer)`.execute(
      this.db,
    );
    for (const c of claims.rows) {
      pass.claimed += 1;
      let outcome: { result: Result; detail: string } | null;
      try {
        outcome = await this.read(c);
      } catch (e) {
        this.log.error(
          { err: e, tenantId: c.tenant_id, deploymentId: c.deployment_id },
          'deployment status read failed unexpectedly',
        );
        outcome = { result: 'failed', detail: 'The status read failed unexpectedly.' };
      }
      if (!outcome) {
        pass.skipped += 1;
        continue;
      }
      if (outcome.result === 'finished') pass.finished += 1;
      else if (outcome.result === 'in_progress') pass.pending += 1;
      else if (outcome.result === 'already_finished') pass.alreadyFinished += 1;
      else pass.failed += 1;
      await this.release(c, outcome, c.prompted ? 'webhook' : 'catch_up').catch((e: unknown) =>
        // The lease lapses and the read is claimed again later; nothing is lost.
        this.log.error({ err: e, deploymentId: c.deployment_id }, 'status read not released'),
      );
    }
    return pass;
  }

  /** One read as the tenant's service principal; null when the claim is no longer ours. */
  private async read(c: {
    tenant_id: string;
    deployment_id: string;
    claim_token: string;
  }): Promise<{ result: Result; detail: string } | null> {
    const scope: TenantScope | null = await withServiceTx(this.db, c.tenant_id, async (trx, s) => {
      const row = await trx
        .selectFrom('deployment_status_reads')
        .select('deployment_id')
        .where('deployment_id', '=', c.deployment_id)
        .where('claim_token', '=', c.claim_token)
        .executeTakeFirst();
      return row ? s : null;
    });
    if (!scope) return null;
    const ctx = { scope, correlationId: randomUUID(), actorType: 'service' as const };
    try {
      const d = await this.releases.refresh(ctx, c.deployment_id);
      if (d.status === 'succeeded' || d.status === 'failed')
        return { result: 'finished', detail: d.statusDetail ?? `GitHub reports ${d.status}.` };
      return {
        result: 'in_progress',
        detail: d.statusDetail?.startsWith('GitHub reports ')
          ? d.statusDetail
          : 'GitHub lists no status for this deployment yet.',
      };
    } catch (e) {
      if (!(e instanceof DomainError)) throw e;
      // Finished meanwhile (a person's refresh, or abandoned): nothing to retry.
      const now = await withServiceTx(this.db, c.tenant_id, (trx) =>
        trx
          .selectFrom('deployments')
          .select('status')
          .where('id', '=', c.deployment_id)
          .executeTakeFirst(),
      );
      if (now && now.status !== 'in_progress')
        return { result: 'already_finished', detail: `Already ${now.status.replace('_', ' ')}.` };
      return { result: 'failed', detail: e.detail.slice(0, 1000) };
    }
  }

  /**
   * Records the read and clears the lease. A delivery that arrived while the read ran keeps its
   * prompt and makes the next read due at once; otherwise the next catch-up (or, after a
   * failure, the back-off) decides when it is read again.
   */
  private release(
    c: { tenant_id: string; deployment_id: string; claim_token: string },
    o: { result: Result; detail: string },
    trigger: 'webhook' | 'catch_up',
  ) {
    const failed = o.result === 'failed';
    return withServiceTx(this.db, c.tenant_id, async (trx) => {
      const cur = await trx
        .selectFrom('deployment_status_reads')
        .select('failures')
        .where('deployment_id', '=', c.deployment_id)
        .where('claim_token', '=', c.claim_token)
        .executeTakeFirst();
      if (!cur) return;
      const failures = failed ? cur.failures + 1 : 0;
      const wait = failed ? failureBackoffSeconds(failures) : CATCH_UP_SECONDS;
      const newer = sql<boolean>`(prompted_at IS NOT NULL AND prompted_at > claimed_at)`;
      await trx
        .updateTable('deployment_status_reads')
        .set({
          last_read_at: new Date(),
          last_trigger: trigger,
          last_result: o.result,
          last_detail: o.detail,
          failures,
          prompted_at: sql<Date | null>`CASE WHEN ${newer} THEN prompted_at END`,
          prompt_delivery_id: sql<string | null>`CASE WHEN ${newer} THEN prompt_delivery_id END`,
          next_read_at: sql<Date>`CASE WHEN ${newer} THEN now() ELSE now() + make_interval(secs => ${wait}::integer) END`,
          claim_token: null,
          claimed_at: null,
          claimed_until: null,
        })
        .where('deployment_id', '=', c.deployment_id)
        .where('claim_token', '=', c.claim_token)
        .execute();
    });
  }

  /** Runs passes until stopped. */
  start(intervalMs: number): { stop(): Promise<void> } {
    let stopped = false;
    let wake: (() => void) | null = null;
    const loop = (async () => {
      while (!stopped) {
        try {
          const p = await this.runOnce();
          if (p.claimed) this.log.info(p, 'deployment status pass');
        } catch (e) {
          this.log.error({ err: e }, 'deployment status pass failed');
        }
        if (!stopped)
          await new Promise<void>((r) => {
            wake = r;
            setTimeout(r, intervalMs).unref();
          });
      }
    })();
    return {
      async stop() {
        stopped = true;
        wake?.();
        await loop;
      },
    };
  }
}
