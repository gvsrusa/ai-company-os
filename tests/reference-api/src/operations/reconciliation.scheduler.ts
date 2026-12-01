import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { Logger } from 'pino';
import { can } from '@aicos/authz';
import { heartbeat, withServiceTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB, LOGGER } from '../tokens.js';
import { ReconciliationService } from './reconciliation.service.js';

export interface SchedulerPass {
  claimed: number;
  ran: number;
  failed: number;
  skipped: number;
}

/** Scheduled runs claimed per pass, and how long a claim protects a schedule from other runners. */
const BATCH = 10;
/** Renewed at least once a minute while a run works, and re-checked before the run is recorded. */
const LEASE_SECONDS = 600;

/**
 * Scheduled reconciliation (INT-011, LIF-010; ADR-0037). The same pattern as the outbox relay
 * (ADR-0036): auth.claim_reconciliation_schedules leases due schedules across tenants with
 * FOR UPDATE SKIP LOCKED and a claim token, so concurrent API processes never run one schedule
 * twice; each schedule then runs as its tenant's service principal (withServiceTx), under RLS,
 * audited as `service`. The claim is released and the next run time set whatever the outcome; a
 * run that could not complete at all is still recorded with its error.
 */
@Injectable()
export class ReconciliationScheduler {
  /** Last successful pass, for the reconciliation_scheduler_last_success metric (ADR-0043). */
  private readonly beat: () => Promise<void>;

  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(ReconciliationService) private readonly recon: ReconciliationService,
    @Inject(LOGGER) private readonly log: Logger,
  ) {
    this.beat = heartbeat(db, 'reconciliation_scheduler', (e) =>
      log.warn({ err: e }, 'scheduler heartbeat not recorded'),
    );
  }

  /** One pass: claim due schedules and run each one. */
  async runOnce(): Promise<SchedulerPass> {
    const pass: SchedulerPass = { claimed: 0, ran: 0, failed: 0, skipped: 0 };
    if (!can('service', 'integration.reconcile')) return pass;
    const claims = await sql<{
      tenant_id: string;
      company_id: string;
      schedule_id: string;
      claim_token: string;
    }>`SELECT * FROM auth.claim_reconciliation_schedules(${BATCH}::integer, ${LEASE_SECONDS}::integer)`.execute(
      this.db,
    );
    for (const c of claims.rows) {
      pass.claimed += 1;
      const startedAt = new Date();
      let attempted = false;
      try {
        // Still ours and still enabled? (Re-checked under RLS as the tenant's principal.)
        const scope: TenantScope | null = await withServiceTx(
          this.db,
          c.tenant_id,
          async (trx, s) => {
            const row = await trx
              .selectFrom('reconciliation_schedules')
              .select('id')
              .where('id', '=', c.schedule_id)
              .where('claim_token', '=', c.claim_token)
              .where('enabled', '=', true)
              .executeTakeFirst();
            return row ? s : null;
          },
        );
        if (!scope) {
          pass.skipped += 1;
          continue;
        }
        const ctx = { scope, correlationId: randomUUID(), actorType: 'service' as const };
        attempted = true;
        try {
          await this.recon.run(ctx, c.company_id, {
            trigger: 'schedule',
            scheduleId: c.schedule_id,
            lease: { scheduleId: c.schedule_id, token: c.claim_token, seconds: LEASE_SECONDS },
          });
          pass.ran += 1;
        } catch (e) {
          pass.failed += 1;
          this.log.error(
            { err: e, tenantId: c.tenant_id, companyId: c.company_id },
            'scheduled reconciliation failed',
          );
          await this.recon.recordFailedRun(ctx, c.company_id, c.schedule_id, startedAt, e);
        }
      } catch (e) {
        pass.failed += 1;
        this.log.error(
          { err: e, tenantId: c.tenant_id, scheduleId: c.schedule_id },
          'scheduled reconciliation not processed',
        );
      } finally {
        await this.release(c.tenant_id, c.schedule_id, c.claim_token, attempted).catch(
          (e: unknown) =>
            // The lease lapses and the schedule is claimed again later; nothing is lost.
            this.log.error({ err: e, scheduleId: c.schedule_id }, 'schedule claim not released'),
        );
      }
    }
    await this.beat();
    return pass;
  }

  private release(tenantId: string, scheduleId: string, token: string, attempted: boolean) {
    return withServiceTx(this.db, tenantId, (trx) =>
      trx
        .updateTable('reconciliation_schedules')
        .set({
          ...(attempted ? { last_run_at: new Date() } : {}),
          next_run_at: sql<Date>`now() + make_interval(mins => interval_minutes)`,
          claim_token: null,
          claimed_until: null,
        })
        .where('id', '=', scheduleId)
        .where('claim_token', '=', token)
        .execute(),
    );
  }

  /** Runs passes until stopped. */
  start(intervalMs: number): { stop(): Promise<void> } {
    let stopped = false;
    let wake: (() => void) | null = null;
    const loop = (async () => {
      while (!stopped) {
        try {
          const p = await this.runOnce();
          if (p.claimed) this.log.info(p, 'reconciliation scheduler pass');
        } catch (e) {
          this.log.error({ err: e }, 'reconciliation scheduler pass failed');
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
