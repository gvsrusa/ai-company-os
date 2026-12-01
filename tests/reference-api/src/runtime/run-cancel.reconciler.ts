import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { Logger } from 'pino';
import { withServiceTx, type DB as Schema } from '@aicos/database';
import { DB, LOGGER } from '../tokens.js';
import { RuntimeService } from './runtime.service.js';

export interface CancelReconcilePass {
  claimed: number;
  /** Temporal accepted the cancel request. */
  delivered: number;
  /** The run ended first, or its workflow is gone: nothing left to deliver. */
  settled: number;
  /** Temporal unavailable, or the run's dispatch still pending: retried after a backoff. */
  pending: number;
}

const BATCH = 20;
/** A claim lapses after this, so a crashed reconciler's records are claimed again. */
const LEASE_SECONDS = 60;

/**
 * Committed cancellations whose delivery to the run's workflow never finished (ADR-0092). The
 * request is written with a pending `run_cancellations` record in its own transaction; the API
 * delivers it after commit. If the process stops in between, or Temporal was unavailable, the
 * record stays pending. This loop leases overdue records
 * (`auth.claim_pending_run_cancellations`, FOR UPDATE SKIP LOCKED, safe in every API process)
 * and, as the tenant's service principal, runs the same delivery the API runs
 * (`RuntimeService.deliverCancellation`) until the outcome is known. Meanwhile the effect fence
 * already refuses every further effect of the run.
 */
@Injectable()
export class RunCancelReconciler {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(RuntimeService) private readonly runtime: RuntimeService,
    @Inject(LOGGER) private readonly log: Logger,
  ) {}

  private async reconcile(c: {
    tenant_id: string;
    run_id: string;
    claim_token: string;
  }): Promise<'delivered' | 'settled' | 'pending'> {
    const found = await withServiceTx(this.db, c.tenant_id, async (trx, scope) => {
      const r = await trx
        .selectFrom('run_cancellations as c')
        .innerJoin('agent_runs as r', 'r.id', 'c.run_id')
        .select(['c.state', 'r.correlation_id'])
        .where('c.run_id', '=', c.run_id)
        .where('c.claim_token', '=', c.claim_token)
        .executeTakeFirst();
      return r ? { ...r, scope } : null;
    });
    if (found?.state !== 'pending') return 'settled';
    const r = await this.runtime.deliverCancellation(
      {
        scope: found.scope,
        correlationId: found.correlation_id ?? randomUUID(),
        actorType: 'service',
      },
      c.run_id,
      'recover',
    );
    return r === 'delivered' ? 'delivered' : r === 'pending' ? 'pending' : 'settled';
  }

  /** One pass: claim overdue deliveries and finish each one. */
  async runOnce(): Promise<CancelReconcilePass> {
    const pass: CancelReconcilePass = { claimed: 0, delivered: 0, settled: 0, pending: 0 };
    const claims = await sql<{ tenant_id: string; run_id: string; claim_token: string }>`
      SELECT tenant_id, run_id, claim_token
        FROM auth.claim_pending_run_cancellations(${BATCH}::integer, ${LEASE_SECONDS}::integer)`.execute(
      this.db,
    );
    for (const c of claims.rows) {
      pass.claimed += 1;
      try {
        pass[await this.reconcile(c)] += 1;
      } catch (e) {
        // The lease lapses and the record is claimed again by a later pass.
        pass.pending += 1;
        this.log.error(
          { err: e, runId: c.run_id, tenantId: c.tenant_id },
          'run cancellation not reconciled',
        );
      }
    }
    return pass;
  }

  start(intervalMs: number, runPass = () => this.runOnce()): { stop(): Promise<void> } {
    let stopped = false;
    let wake: (() => void) | null = null;
    const loop = (async () => {
      while (!stopped) {
        let full = false;
        try {
          const p = await runPass();
          full = p.claimed >= BATCH;
          if (p.claimed) this.log.info(p, 'run cancellation reconciler pass');
        } catch (e) {
          this.log.error({ err: e }, 'run cancellation reconciler pass failed');
        }
        if (!full && !stopped)
          await new Promise<void>((r) => {
            wake = r;
            setTimeout(r, intervalMs);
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
