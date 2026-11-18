import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { Logger } from 'pino';
import { can } from '@aicos/authz';
import { DomainError } from '@aicos/domain';
import { withServiceTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB, LOGGER } from '../tokens.js';
import { TrackerFailureRecorded, TrackersService } from './trackers.service.js';

export interface TrackerSyncPass {
  claimed: number;
  synced: number;
  failed: number;
  skipped: number;
}

/** Links claimed per pass. */
const BATCH = 20;
/** How long a claim protects a link from other runners while it syncs. */
const LEASE_SECONDS = 300;
/**
 * A failed sync keeps its claim as the retry back-off: 15 minutes after the first failure,
 * doubling with each consecutive failure, at most a day. A success resets it.
 */
const RETRY_AFTER_SECONDS = 900;
const MAX_RETRY_AFTER_SECONDS = 86_400;
export const retryAfterSeconds = (failures: number): number =>
  Math.min(RETRY_AFTER_SECONDS * 2 ** Math.max(0, failures - 1), MAX_RETRY_AFTER_SECONDS);

/**
 * Scheduled tracker sync (WORK-003, INT-006; ADR-0042 amendment). The ADR-0037 claim/lease loop:
 * auth.claim_tracker_syncs leases links an `issues` webhook flagged (`needs_sync`) across tenants
 * with FOR UPDATE SKIP LOCKED and a claim token, so concurrent API processes never sync one link
 * twice at once; each link is then synced by its tenant's service principal (withServiceTx),
 * under RLS, audited as `service`, through the same TrackersService.sync a person uses. Links
 * with a conflict waiting for a person are never claimed. A sync that failed is recorded on the
 * link and keeps its lease as a growing back-off (retryAfterSeconds), so it is retried later
 * rather than every pass.
 */
@Injectable()
export class TrackerSyncScheduler {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(TrackersService) private readonly trackers: TrackersService,
    @Inject(LOGGER) private readonly log: Logger,
  ) {}

  /** One pass: claim flagged links and sync each one. */
  async runOnce(): Promise<TrackerSyncPass> {
    const pass: TrackerSyncPass = { claimed: 0, synced: 0, failed: 0, skipped: 0 };
    if (!can('service', 'tracker.sync')) return pass;
    const claims = await sql<{
      tenant_id: string;
      company_id: string;
      link_id: string;
      claim_token: string;
    }>`SELECT * FROM auth.claim_tracker_syncs(${BATCH}::integer, ${LEASE_SECONDS}::integer)`.execute(
      this.db,
    );
    for (const c of claims.rows) {
      pass.claimed += 1;
      let ok = false;
      let ctx: { scope: TenantScope; correlationId: string; actorType: 'service' } | null = null;
      try {
        // Still ours and still flagged? (Re-checked under RLS as the tenant's principal.)
        const scope: TenantScope | null = await withServiceTx(
          this.db,
          c.tenant_id,
          async (trx, s) => {
            const row = await trx
              .selectFrom('tracker_links')
              .select('id')
              .where('id', '=', c.link_id)
              .where('sync_claim_token', '=', c.claim_token)
              .where('needs_sync', '=', true)
              .executeTakeFirst();
            return row ? s : null;
          },
        );
        if (!scope) {
          pass.skipped += 1;
          ok = true;
          continue;
        }
        ctx = { scope, correlationId: randomUUID(), actorType: 'service' as const };
        const r = await this.trackers.sync(ctx, c.link_id);
        // A failed read or write is already recorded on the link and audited by sync().
        ok = r.outcome !== 'failed';
        if (ok) pass.synced += 1;
        else pass.failed += 1;
      } catch (e) {
        pass.failed += 1;
        this.log.error(
          { err: e, tenantId: c.tenant_id, linkId: c.link_id },
          'scheduled tracker sync failed',
        );
        // Not reaching the tracker (or an unexpected error) is recorded on the link too; a
        // provider failure sync() recorded itself.
        if (ctx && !(e instanceof TrackerFailureRecorded))
          await this.trackers
            .recordScheduledFailure(
              ctx,
              c.link_id,
              e instanceof DomainError ? e.detail : 'The scheduled sync failed unexpectedly.',
            )
            .catch((err: unknown) =>
              this.log.error({ err, linkId: c.link_id }, 'tracker sync failure not recorded'),
            );
      } finally {
        await this.release(c.tenant_id, c.link_id, c.claim_token, ok).catch((e: unknown) =>
          // The lease lapses and the link is claimed again later; nothing is lost.
          this.log.error({ err: e, linkId: c.link_id }, 'tracker sync claim not released'),
        );
      }
    }
    return pass;
  }

  /**
   * Clears the claim and the failure count, or after a failure keeps the claim as the retry
   * back-off, growing with each consecutive failure.
   */
  private release(tenantId: string, linkId: string, token: string, ok: boolean) {
    return withServiceTx(this.db, tenantId, async (trx) => {
      if (ok) {
        await trx
          .updateTable('tracker_links')
          .set({ sync_claim_token: null, sync_claimed_until: null, sync_failures: 0 })
          .where('id', '=', linkId)
          .where('sync_claim_token', '=', token)
          .execute();
        return;
      }
      const cur = await trx
        .selectFrom('tracker_links')
        .select('sync_failures')
        .where('id', '=', linkId)
        .where('sync_claim_token', '=', token)
        .executeTakeFirst();
      if (!cur) return;
      const failures = cur.sync_failures + 1;
      await trx
        .updateTable('tracker_links')
        .set({
          sync_failures: failures,
          sync_claimed_until: sql<Date>`now() + make_interval(secs => ${retryAfterSeconds(failures)}::integer)`,
        })
        .where('id', '=', linkId)
        .where('sync_claim_token', '=', token)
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
          if (p.claimed) this.log.info(p, 'tracker sync scheduler pass');
        } catch (e) {
          this.log.error({ err: e }, 'tracker sync scheduler pass failed');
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
