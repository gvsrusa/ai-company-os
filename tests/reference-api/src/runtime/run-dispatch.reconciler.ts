import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { Logger } from 'pino';
import { withServiceTx, type DB as Schema } from '@aicos/database';
import { DB, LOGGER } from '../tokens.js';
import { RuntimeService } from './runtime.service.js';

export interface DispatchReconcilePass {
  claimed: number;
  /** Workflows started now, or found already started and recorded. */
  started: number;
  /** Refused definitively: the run records dispatch_failed (or cancelled before it started). */
  refused: number;
  /** Temporal unavailable or the answer ambiguous: left pending, retried after a backoff. */
  pending: number;
  /** Settled meanwhile by the after-commit dispatch, or the claim was taken over. */
  skipped: number;
}

const BATCH = 20;
/** A claim lapses after this, so a crashed reconciler's records are claimed again. */
const LEASE_SECONDS = 120;

/**
 * Committed runs whose hand-off never finished (ADR-0065). Every run is created with a pending
 * dispatch record in its own transaction; the API dispatches it after commit and settles the
 * record. If the process stops in between, or the hand-off was ambiguous, the record stays
 * pending. This loop leases records past their due time
 * (auth.claim_pending_run_dispatches_routed, FOR UPDATE SKIP LOCKED, safe in every API process;
 * older API processes use the original claim, which leases them only legacy-route records, so a
 * ledger run is never recovered onto the base queue — ADR-0081) and, as the tenant's service principal,
 * runs the same dispatch the API runs (`RuntimeService.dispatchRun`): it starts the
 * deterministic workflow `agent-run-<id>` with duplicate ids rejected — "already started" is
 * success — and settles the record and any run intent bound to the run exactly once. An
 * ambiguous answer leaves the record pending; only a definitive refusal fails the run.
 */
@Injectable()
export class RunDispatchReconciler {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(RuntimeService) private readonly runtime: RuntimeService,
    @Inject(LOGGER) private readonly log: Logger,
  ) {}

  private async reconcile(c: {
    tenant_id: string;
    run_id: string;
    claim_token: string;
  }): Promise<'started' | 'refused' | 'pending' | 'skipped'> {
    const found = await withServiceTx(this.db, c.tenant_id, async (trx, scope) => {
      const r = await trx
        .selectFrom('run_dispatches as d')
        .innerJoin('agent_runs as r', 'r.id', 'd.run_id')
        .select(['d.state', 'r.correlation_id'])
        .where('d.run_id', '=', c.run_id)
        .where('d.claim_token', '=', c.claim_token)
        .executeTakeFirst();
      return r ? { ...r, scope } : null;
    });
    if (found?.state !== 'pending') return 'skipped';
    const r = await this.runtime.dispatchRun(
      {
        scope: found.scope,
        correlationId: found.correlation_id ?? randomUUID(),
        actorType: 'service',
      },
      c.run_id,
      'recover',
    );
    return r.state === 'settled' ? 'skipped' : r.state;
  }

  /** One pass: claim overdue dispatches and finish each one. */
  async runOnce(): Promise<DispatchReconcilePass> {
    const pass: DispatchReconcilePass = {
      claimed: 0,
      started: 0,
      refused: 0,
      pending: 0,
      skipped: 0,
    };
    const claims = await sql<{ tenant_id: string; run_id: string; claim_token: string }>`
      SELECT tenant_id, run_id, claim_token
        FROM auth.claim_pending_run_dispatches_routed(${BATCH}::integer, ${LEASE_SECONDS}::integer)`.execute(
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
          'run dispatch not reconciled',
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
          if (p.claimed) this.log.info(p, 'run dispatch reconciler pass');
        } catch (e) {
          this.log.error({ err: e }, 'run dispatch reconciler pass failed');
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
