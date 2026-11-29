import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { Logger } from 'pino';
import type { z } from 'zod';
import { PushPayload, type WorkQueueItem, type WorkQueueKind } from '@aicos/contracts';
import { can } from '@aicos/authz';
import { isRole, type Role } from '@aicos/domain';
import {
  guardedRequest,
  NetworkRefused,
  OutboundError,
  subscriptionNetPolicy,
} from '@aicos/integrations';
import {
  membershipRole,
  withServiceTx,
  withTenantTx,
  withUserTx,
  type DB as Schema,
  type PushKind,
  type TenantScope,
} from '@aicos/database';
import { CURSORS, DB, ENV, LOGGER } from '../tokens.js';
import type { Env } from '../config/env.js';
import type { CursorCodec } from '../common/cursor.js';
import { WorkQueueService } from '../operations/work-queue.service.js';
import { DeploymentVerificationService } from '../releases/verification.service.js';
import { pushRequest } from './web-push.js';

type Item = z.infer<typeof WorkQueueItem>;
type QueueKind = z.infer<typeof WorkQueueKind>;

export interface PushPass {
  claimed: number;
  sent: number;
  skipped: number;
  failed: number;
  gone: number;
}

const BATCH = 50;
const LEASE_SECONDS = 60;
/** An item that waited this long for a sender is no longer news; it stays in the queue. */
const MAX_AGE_MS = 60 * 60 * 1000;
/** How long the push service may hold the message for an offline browser. */
const TTL_SECONDS = 4 * 3600;
/** Pages of the subscriber's own queue searched for the item (100 items each). */
const MAX_QUEUE_PAGES = 20;

/** Generic lock-screen text: the kind and the company, never a title or other content. */
const TEXT: Record<QueueKind, string> = {
  approval: 'A decision is waiting for you in',
  task_review: 'A task needs your review in',
  failed_run: 'A run you started failed in',
  blocked_task: 'A blocked task is waiting for you in',
  failed_handoff: 'An authorized run did not start in',
  verification_due: 'A production release needs a post-release check in',
  migration_ready: 'A consumer migration is ready to complete in',
  // Not pushed (no push kind delivers it, ADR-0089); listed so the text table stays complete.
  staging_invalidated: 'A live release’s staging evidence no longer holds in',
};
/** A `verification_due` item whose deciding check failed (ADR-0076, link anchor `recovery`). */
const FAILED_CHECK_TEXT = 'A production release failed its post-release check in';

/**
 * The work-queue kind a delivery stands for. A failed handoff (ADR-0056) is delivered under the
 * `failed_run` opt-in; its episode names the intent (`run_intent:<id>`, apps/worker push-plan).
 */
export function queueKindOf(kind: PushKind, episode: string): QueueKind {
  return kind === 'failed_run' && episode.startsWith('run_intent:') ? 'failed_handoff' : kind;
}
const company = (name: string) => (name.length > 60 ? `${name.slice(0, 59)}…` : name);

/** The same app path the web queue links to (apps/web/src/components/attention.ts queueHref). */
export function itemPath(tenantId: string, link: Item['link']): string {
  const base = `/t/${tenantId}`;
  const path =
    link.resource === 'task'
      ? `${base}/task/${link.id}`
      : link.resource === 'interface'
        ? `${base}/i/${link.id}`
        : link.resource === 'application'
          ? `${base}/a/${link.id}`
          : link.resource === 'approval_request'
            ? `${base}/approvals/${link.id}`
            : link.resource === 'deployment'
              ? `${base}/d/${link.id}`
              : `${base}/cr/${link.id}`;
  return link.tab ? `${path}?tab=${link.tab}` : path;
}

/** The encrypted payload for one queue item; validated, so its URL is always an app path. */
export function payloadFor(tenantId: string, item: Item): z.infer<typeof PushPayload> {
  return PushPayload.parse({
    title: 'AI Company OS',
    body: `${item.link.anchor === 'recovery' ? FAILED_CHECK_TEXT : TEXT[item.kind]} ${company(item.company.name)}.`,
    url: itemPath(tenantId, item.link),
    tag: `${item.kind}:${item.record.id}`,
  });
}

interface Claimed {
  id: string;
  subscription_id: string;
  kind: PushKind;
  episode: string;
  record_id: string;
  created_at: Date;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  kinds: PushKind[];
}

type Outcome =
  | { status: 'sent'; code: number }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; reason: string; code: number | null }
  | { status: 'gone'; code: number };

/**
 * Push sender (ADR-0058). The outbox relay plans pending deliveries; this loop sends them, in the
 * same leased-claim pattern as the reconciliation scheduler (ADR-0037), so every API process may
 * run it. For each delivery, at send time:
 *
 * 1. The subscriber must still be an active member — the same check TenantGuard makes for a
 *    request (membershipRole under their own identity).
 * 2. The item must be in the subscriber's own work queue now: WorkQueueService.list, evaluated
 *    exactly as their GET /work-queue would be (their role, RLS as them), so whoever the queue
 *    would not show the item to is never notified (approval separation of duties, the task
 *    creator never reviewing their own work, the failed run's starter, the blocker, a failed
 *    handoff's author while they may still start runs). A `failed_run` delivery whose episode
 *    names a run intent is looked up as a `failed_handoff` item (`queueKindOf`). A
 *    `verification_due` delivery is sent only while its episode is still the deployment's
 *    current one (ADR-0072).
 * 3. The message is generic text plus a same-origin app path, encrypted to the browser; the
 *    request goes through the guarded HTTP client (public addresses only). A 404/410 from the
 *    push service removes the subscription. Failures are recorded, not retried: the item stays
 *    in the queue, which is the source of truth.
 */
@Injectable()
export class PushSender {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(ENV) private readonly env: Env,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
    @Inject(WorkQueueService) private readonly queue: WorkQueueService,
    @Inject(DeploymentVerificationService)
    private readonly verification: DeploymentVerificationService,
    @Inject(LOGGER) private readonly log: Logger,
  ) {}

  /** The subscriber's own queue item for this record, or null when it is not theirs to act on. */
  private async queueItem(
    scope: TenantScope,
    role: Role,
    kind: QueueKind,
    recordId: string,
  ): Promise<Item | null> {
    let cursor: string | undefined;
    for (let i = 0; i < MAX_QUEUE_PAGES; i += 1) {
      const page = await this.queue.list(scope, role, this.cursors, {
        kind,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      const hit = page.items.find((x) => x.record.id === recordId);
      if (hit) return hit;
      if (!page.nextCursor) return null;
      cursor = page.nextCursor;
    }
    return null;
  }

  /**
   * Whether a verification follow-up's episode is still the deployment's current one (ADR-0072):
   * a delivery planned for a check that has since been corrected is not sent, even when the
   * correction is itself due again (that is its own episode, with its own delivery).
   */
  private async currentEpisode(scope: TenantScope, deploymentId: string, episode: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      const d = await trx
        .selectFrom('deployments')
        .selectAll()
        .where('id', '=', deploymentId)
        .executeTakeFirst();
      if (!d) return false;
      return (await this.verification.followUps(trx, [d])).get(d.id)?.episode === episode;
    });
  }

  private async send(d: Claimed, payload: string): Promise<Outcome> {
    const vapid = this.env.VAPID;
    if (!vapid) return { status: 'skipped', reason: 'push is not configured' };
    const req = pushRequest(vapid, d, payload, TTL_SECONDS);
    try {
      const r = await guardedRequest({
        url: d.endpoint,
        method: 'POST',
        headers: { ...req.headers, 'user-agent': 'aicos-push' },
        body: req.body,
        policy: subscriptionNetPolicy(this.env.LOOPBACK_INTEGRATIONS),
        timeoutMs: 10_000,
        maxBytes: 4096,
        overflow: 'truncate',
      });
      if (r.status >= 200 && r.status < 300) return { status: 'sent', code: r.status };
      if (r.status === 404 || r.status === 410) return { status: 'gone', code: r.status };
      return { status: 'failed', reason: `HTTP ${r.status}`, code: r.status };
    } catch (e) {
      if (e instanceof NetworkRefused || e instanceof OutboundError)
        return { status: 'failed', reason: e.message.slice(0, 300), code: null };
      throw e;
    }
  }

  private async process(c: { tenant_id: string; delivery_id: string; claim_token: string }) {
    const d = await withServiceTx(this.db, c.tenant_id, (trx) =>
      trx
        .selectFrom('push_deliveries as d')
        .innerJoin('push_subscriptions as s', 's.id', 'd.subscription_id')
        .select([
          'd.id',
          'd.subscription_id',
          'd.kind',
          'd.episode',
          'd.record_id',
          'd.created_at',
          's.user_id',
          's.endpoint',
          's.p256dh',
          's.auth',
          's.kinds',
        ])
        .where('d.id', '=', c.delivery_id)
        .where('d.claim_token', '=', c.claim_token)
        .where('d.status', '=', 'pending')
        .executeTakeFirst(),
    );
    if (!d) return null; // the subscription was removed, or another sender took over
    let outcome: Outcome;
    if (!d.kinds.includes(d.kind)) outcome = { status: 'skipped', reason: 'kind turned off' };
    else if (Date.now() - d.created_at.getTime() > MAX_AGE_MS)
      outcome = { status: 'skipped', reason: 'expired before sending' };
    else {
      const role = await withUserTx(this.db, d.user_id, (trx) => membershipRole(trx, c.tenant_id));
      const item =
        role && isRole(role) && can(role, 'tenant.read')
          ? await this.queueItem(
              { tenantId: c.tenant_id, userId: d.user_id },
              role,
              queueKindOf(d.kind, d.episode),
              d.record_id,
            )
          : null;
      if (!role || !isRole(role)) outcome = { status: 'skipped', reason: 'not an active member' };
      else if (!item) outcome = { status: 'skipped', reason: 'not actionable by the subscriber' };
      else if (
        d.kind === 'verification_due' &&
        !(await this.currentEpisode(
          { tenantId: c.tenant_id, userId: d.user_id },
          d.record_id,
          d.episode,
        ))
      )
        outcome = { status: 'skipped', reason: 'a later verification episode replaced it' };
      else outcome = await this.send(d, JSON.stringify(payloadFor(c.tenant_id, item)));
    }
    await withServiceTx(this.db, c.tenant_id, async (trx) => {
      if (outcome.status === 'gone') {
        // The push service says the browser unsubscribed: forget it (and its deliveries).
        await trx.deleteFrom('push_subscriptions').where('id', '=', d.subscription_id).execute();
        return;
      }
      await trx
        .updateTable('push_deliveries')
        .set({
          status: outcome.status,
          reason: 'reason' in outcome ? outcome.reason : null,
          response_status: 'code' in outcome ? outcome.code : null,
          finished_at: new Date(),
          claim_token: null,
          claimed_until: null,
        })
        .where('id', '=', d.id)
        .where('claim_token', '=', c.claim_token)
        .execute();
    });
    return outcome.status;
  }

  /** One pass: claim pending deliveries and process each one. */
  async runOnce(): Promise<PushPass> {
    const pass: PushPass = { claimed: 0, sent: 0, skipped: 0, failed: 0, gone: 0 };
    // Sending a planned push is event delivery by the tenant's service principal (ADR-0036).
    if (!can('service', 'events.relay')) return pass;
    const claims = await sql<{ tenant_id: string; delivery_id: string; claim_token: string }>`
      SELECT * FROM auth.claim_push_deliveries(${BATCH}::integer, ${LEASE_SECONDS}::integer)`.execute(
      this.db,
    );
    for (const c of claims.rows) {
      pass.claimed += 1;
      try {
        const status = await this.process(c);
        if (status) pass[status] += 1;
      } catch (e) {
        // The lease lapses and the delivery is claimed again by a later pass.
        this.log.error(
          { err: e, deliveryId: c.delivery_id, tenantId: c.tenant_id },
          'push delivery not processed',
        );
      }
    }
    return pass;
  }

  start(intervalMs: number): { stop(): Promise<void> } {
    let stopped = false;
    let wake: (() => void) | null = null;
    const loop = (async () => {
      while (!stopped) {
        let full = false;
        try {
          const p = await this.runOnce();
          full = p.claimed >= BATCH;
          if (p.claimed) this.log.info(p, 'push sender pass');
        } catch (e) {
          this.log.error({ err: e }, 'push sender pass failed');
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
