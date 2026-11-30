import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { Logger } from 'pino';
import { withServiceTx, type DB as Schema } from '@aicos/database';
import { DB, LOGGER } from '../tokens.js';
import { PlanningService } from './planning.service.js';

export interface PlanDispatchPass {
  claimed: number;
  /** Workflows started now, or confirmed started (running or ended) and recorded. */
  started: number;
  /** Failed definitively: refused by Temporal, or confirmed missing after the retry window. */
  refused: number;
  /** Temporal unavailable or the answer ambiguous: left pending, retried after a backoff. */
  pending: number;
  /** Settled meanwhile by the after-commit dispatch (or a replay), or the claim was taken over. */
  skipped: number;
}

const BATCH = 20;
/** A claim lapses after this, so a crashed reconciler's records are claimed again. */
const LEASE_SECONDS = 120;

/**
 * Committed plan drafts whose hand-off never finished (ADR-0086). Every draft is created with a
 * pending dispatch record in its own transaction; the API dispatches it after commit and settles
 * the record. If the process stops in between, or the hand-off was ambiguous, the record stays
 * pending. This loop leases records past their due time (auth.claim_pending_plan_dispatches,
 * FOR UPDATE SKIP LOCKED, safe in every API process) and, as the tenant's service principal,
 * runs the same dispatch the API runs (`PlanningService.dispatch`, mode `recover`): it describes
 * the draft's own workflow before deciding to start it, starts it only on the draft's persisted
 * route with duplicate ids rejected, and never past the record's retry window. A confirmed
 * workflow — running or ended — is handed to the outcome reconciler (ADR-0062).
 */
@Injectable()
export class PlanDispatchReconciler {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(PlanningService) private readonly planning: PlanningService,
    @Inject(LOGGER) private readonly log: Logger,
  ) {}

  private async reconcile(c: {
    tenant_id: string;
    draft_id: string;
    claim_token: string;
  }): Promise<'started' | 'refused' | 'pending' | 'skipped'> {
    const found = await withServiceTx(this.db, c.tenant_id, async (trx, scope) => {
      const r = await trx
        .selectFrom('plan_dispatches')
        .select(['state'])
        .where('draft_id', '=', c.draft_id)
        .where('claim_token', '=', c.claim_token)
        .executeTakeFirst();
      return r ? { ...r, scope } : null;
    });
    if (found?.state !== 'pending') return 'skipped';
    const r = await this.planning.dispatch(
      { scope: found.scope, correlationId: randomUUID(), actorType: 'service' },
      c.draft_id,
      'recover',
    );
    return r.state === 'settled' ? 'skipped' : r.state;
  }

  /** One pass: claim overdue plan dispatches and finish each one. */
  async runOnce(): Promise<PlanDispatchPass> {
    const pass: PlanDispatchPass = { claimed: 0, started: 0, refused: 0, pending: 0, skipped: 0 };
    const claims = await sql<{ tenant_id: string; draft_id: string; claim_token: string }>`
      SELECT tenant_id, draft_id, claim_token
        FROM auth.claim_pending_plan_dispatches(${BATCH}::integer, ${LEASE_SECONDS}::integer)`.execute(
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
          { err: e, draftId: c.draft_id, tenantId: c.tenant_id },
          'plan dispatch not reconciled',
        );
      }
    }
    return pass;
  }

  start(
    intervalMs: number,
    run: () => Promise<PlanDispatchPass> = () => this.runOnce(),
  ): { stop(): Promise<void> } {
    let stopped = false;
    let wake: (() => void) | null = null;
    const loop = (async () => {
      while (!stopped) {
        let full = false;
        try {
          const p = await run();
          full = p.claimed >= BATCH;
          if (p.claimed) this.log.info(p, 'plan dispatch reconciler pass');
        } catch (e) {
          this.log.error({ err: e }, 'plan dispatch reconciler pass failed');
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
