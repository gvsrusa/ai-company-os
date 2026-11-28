import { randomUUID } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { Logger } from 'pino';
import { can } from '@aicos/authz';
import { deliveryBackoffMs, EVENT_DELIVERY_MAX_ATTEMPTS } from '@aicos/domain';
import {
  guardedRequest,
  NetworkRefused,
  OutboundError,
  SecretUnavailable,
  signEvent,
  subscriptionNetPolicy,
  type MasterKeyring,
} from '@aicos/integrations';
import { resolveInTx } from './vault.js';
import { planPush, PUSH_EVENT_TYPES } from './push-plan.js';
import { heartbeat, withServiceTx, type DB, type TenantScope } from '@aicos/database';

/**
 * Outbox relay (PRD INT-012, ADR-0036). Runs in the platform worker process as a loop.
 *
 * 1. auth.claim_outbox_events leases up to 50 due events across tenants (FOR UPDATE SKIP LOCKED
 *    plus a lease, so two relays never claim the same event) and returns only ids per tenant.
 * 2. Each event is processed inside withServiceTx for its tenant: as the tenant's service
 *    principal, under RLS, re-locking the row and checking the claim token. Its company's active
 *    subscriptions for the event type get a signed HTTPS POST; every attempt is recorded in
 *    event_deliveries; failures retry with exponential backoff up to 8 attempts, the last one
 *    dead-letters (audited as the service). published_at is set once every subscription has
 *    either succeeded or been dead-lettered. A person may start a new round of attempts for a
 *    dead-lettered (event, subscription) (ADR-0048); the event is then queued again.
 * 3. Before that, an event that can make a work-queue item actionable plans browser pushes
 *    (ADR-0058) in its own service transaction: pending push_deliveries rows, one per
 *    (subscription, episode). The API's push sender re-checks eligibility and sends them. A
 *    planning failure is logged and never holds up webhook delivery.
 */
export interface RelayOptions {
  /** app_runtime connection: the relay acts only through the service principal and RLS. */
  db: Kysely<DB>;
  log: Logger;
  /** ALLOW_LOOPBACK_INTEGRATION_TARGETS. */
  loopbackTargets: boolean;
  /** Where env: signing secrets are resolved (default: this process's environment). */
  secrets?: Record<string, string | undefined>;
  /** The secret store's keyring for vault: signing secrets (ADR-0047); null: refused. */
  keyring?: MasterKeyring | null;
  batchSize?: number;
  leaseSeconds?: number;
  backoffMs?: (failedAttempts: number) => number;
  intervalMs?: number;
  timeoutMs?: number;
}

export interface RelayPass {
  claimed: number;
  delivered: number;
  failed: number;
  deadLettered: number;
  published: number;
  /** Browser pushes planned (ADR-0058). */
  pushesPlanned: number;
}

type Trx = Transaction<DB>;

interface Attempt {
  ok: boolean;
  status: number | null;
  error: string | null;
  durationMs: number;
}

export function createOutboxRelay(opts: RelayOptions) {
  const batch = opts.batchSize ?? 50;
  const lease = opts.leaseSeconds ?? 120;
  const backoff = opts.backoffMs ?? ((n: number) => deliveryBackoffMs(n));
  const policy = subscriptionNetPolicy(opts.loopbackTargets);
  // Last successful pass, for the outbox_relay_last_success metric (NFR-008, ADR-0043).
  const beat = heartbeat(opts.db, 'outbox_relay', (e) =>
    opts.log.warn({ err: e }, 'relay heartbeat not recorded'),
  );

  async function post(
    url: string,
    body: string,
    headers: Record<string, string>,
  ): Promise<Attempt> {
    const started = Date.now();
    try {
      const r = await guardedRequest({
        url,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'aicos-event-relay',
          ...headers,
        },
        body,
        policy,
        overflow: 'truncate',
        maxBytes: 4096,
        ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      });
      const ok = r.status >= 200 && r.status < 300;
      return {
        ok,
        status: r.status,
        error: ok ? null : `HTTP ${r.status}`,
        durationMs: Date.now() - started,
      };
    } catch (e) {
      if (e instanceof NetworkRefused || e instanceof OutboundError)
        return {
          ok: false,
          status: null,
          error: e.message.slice(0, 500),
          durationMs: Date.now() - started,
        };
      throw e;
    }
  }

  async function processEvent(
    trx: Trx,
    scope: TenantScope,
    claimToken: string,
    eventId: string,
    pass: RelayPass,
  ): Promise<void> {
    const ev = await trx
      .selectFrom('outbox_events')
      .selectAll()
      .where('id', '=', eventId)
      .where('claim_token', '=', claimToken)
      .where('published_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    // Another relay took over after our lease lapsed, or the event was already published.
    if (!ev) return;
    const subs = ev.company_id
      ? await trx
          .selectFrom('event_subscriptions')
          .selectAll()
          .where('company_id', '=', ev.company_id)
          .where('status', '=', 'active')
          .where('created_at', '<=', ev.created_at)
          .where(sql<boolean>`${ev.event_type} = ANY(event_types)`)
          .orderBy('created_at')
          .execute()
      : [];
    const body = JSON.stringify({
      id: ev.id,
      type: ev.event_type,
      tenantId: ev.tenant_id,
      companyId: ev.company_id,
      occurredAt: ev.created_at.toISOString(),
      aggregate: { type: ev.aggregate_type, id: ev.aggregate_id, version: ev.aggregate_version },
      data: ev.payload,
    });
    const now = Date.now();
    const pending: number[] = [];
    for (const sub of subs) {
      // The current round: 1, or the latest redelivery a person requested (ADR-0048).
      const requested = await trx
        .selectFrom('event_redeliveries')
        .select((eb) => eb.fn.max('round').as('round'))
        .where('event_id', '=', ev.id)
        .where('subscription_id', '=', sub.id)
        .executeTakeFirst();
      const round = requested?.round ?? 1;
      const attempts = await trx
        .selectFrom('event_deliveries')
        .select(['attempt', 'outcome', 'attempted_at'])
        .where('event_id', '=', ev.id)
        .where('subscription_id', '=', sub.id)
        .where('round', '=', round)
        .orderBy('attempt')
        .execute();
      if (attempts.some((a) => a.outcome !== 'failed')) continue;
      const last = attempts.at(-1);
      if (last) {
        const dueAt = last.attempted_at.getTime() + backoff(attempts.length);
        if (dueAt > now) {
          pending.push(dueAt);
          continue;
        }
      }
      const attempt = attempts.length + 1;
      let result: Attempt;
      let secret: string | null = null;
      let unavailable = 'the signing secret is not available to the relay';
      try {
        secret = await resolveInTx(
          trx,
          { db: opts.db, keyring: opts.keyring ?? null, log: opts.log },
          sub.secret_ref,
          scope.tenantId,
          sub.company_id,
          opts.secrets ?? process.env,
        );
      } catch (e) {
        if (!(e instanceof SecretUnavailable)) throw e;
        // Value-free reasons only (missing, revoked, store off, undecryptable).
        if (sub.secret_ref.startsWith('vault:'))
          unavailable = `the signing secret is not available: ${e.message}`.slice(0, 500);
      }
      if (!secret) {
        result = {
          ok: false,
          status: null,
          error: unavailable,
          durationMs: 0,
        };
      } else {
        const ts = Math.floor(Date.now() / 1000);
        result = await post(sub.target_url, body, {
          'x-aicos-event-id': ev.id,
          'x-aicos-event-type': ev.event_type,
          'x-aicos-timestamp': String(ts),
          'x-aicos-signature': signEvent(body, ts, secret),
          'x-aicos-delivery-attempt': String(attempt),
          'x-aicos-delivery-round': String(round),
        });
      }
      const outcome = result.ok
        ? 'delivered'
        : attempt >= EVENT_DELIVERY_MAX_ATTEMPTS
          ? 'dead_lettered'
          : 'failed';
      await trx
        .insertInto('event_deliveries')
        .values({
          tenant_id: scope.tenantId,
          company_id: sub.company_id,
          subscription_id: sub.id,
          event_id: ev.id,
          event_type: ev.event_type,
          round,
          attempt,
          outcome,
          response_status: result.status,
          error: result.ok ? null : (result.error ?? 'delivery failed'),
          duration_ms: result.durationMs,
        })
        .execute();
      if (outcome === 'delivered') pass.delivered += 1;
      else if (outcome === 'failed') {
        pass.failed += 1;
        pending.push(Date.now() + backoff(attempt));
      } else {
        pass.deadLettered += 1;
        // Bookkeeping of the relay itself is audited, not re-published (no events about events).
        await trx
          .insertInto('audit_events')
          .values({
            tenant_id: scope.tenantId,
            actor_type: 'service',
            actor_id: scope.userId,
            action: 'event_delivery.dead_lettered',
            resource_type: 'event_subscription',
            resource_id: sub.id,
            correlation_id: randomUUID(),
            event_metadata: JSON.stringify({
              eventId: ev.id,
              eventType: ev.event_type,
              round,
              attempts: attempt,
              lastError: result.error,
            }),
          })
          .execute();
      }
    }
    if (pending.length === 0) {
      await trx
        .updateTable('outbox_events')
        .set({ published_at: new Date(), claim_token: null, claimed_until: null })
        .where('id', '=', ev.id)
        .execute();
      pass.published += 1;
    } else {
      await trx
        .updateTable('outbox_events')
        .set({
          next_attempt_at: new Date(Math.min(...pending)),
          claim_token: null,
          claimed_until: null,
        })
        .where('id', '=', ev.id)
        .execute();
    }
  }

  /** One pass: claim a batch and process it. */
  async function runOnce(): Promise<RelayPass> {
    const pass: RelayPass = {
      claimed: 0,
      delivered: 0,
      failed: 0,
      deadLettered: 0,
      published: 0,
      pushesPlanned: 0,
    };
    const claims = await sql<{ tenant_id: string; claim_token: string; event_ids: string[] }>`
      SELECT * FROM auth.claim_outbox_events(${batch}::integer, ${lease}::integer)`.execute(
      opts.db,
    );
    for (const c of claims.rows) {
      pass.claimed += c.event_ids.length;
      for (const id of c.event_ids) {
        try {
          await withServiceTx(opts.db, c.tenant_id, async (trx) => {
            if (!can('service', 'events.relay')) return;
            const ev = await trx
              .selectFrom('outbox_events')
              .select([
                'id',
                'event_type',
                'aggregate_type',
                'aggregate_id',
                'company_id',
                'created_at',
                'payload',
              ])
              .where('id', '=', id)
              .where('claim_token', '=', c.claim_token)
              .where('published_at', 'is', null)
              .executeTakeFirst();
            if (ev && PUSH_EVENT_TYPES.has(ev.event_type))
              pass.pushesPlanned += await planPush(trx, c.tenant_id, ev);
          });
        } catch (e) {
          opts.log.error({ err: e, eventId: id, tenantId: c.tenant_id }, 'push not planned');
        }
        try {
          await withServiceTx(opts.db, c.tenant_id, async (trx, scope) => {
            if (!can('service', 'events.relay')) throw new Error('events.relay is not granted');
            await processEvent(trx, scope, c.claim_token, id, pass);
          });
        } catch (e) {
          // The lease lapses and the event is claimed again later; nothing is lost.
          opts.log.error(
            { err: e, eventId: id, tenantId: c.tenant_id },
            'outbox event not processed',
          );
        }
      }
    }
    await beat();
    return pass;
  }

  /** Runs passes until stopped; a full batch is followed immediately by the next pass. */
  function start(): { stop(): Promise<void> } {
    let stopped = false;
    let wake: (() => void) | null = null;
    const loop = (async () => {
      while (!stopped) {
        let full = false;
        try {
          const p = await runOnce();
          full = p.claimed >= batch;
          if (p.claimed) opts.log.info(p, 'outbox relay pass');
        } catch (e) {
          opts.log.error({ err: e }, 'outbox relay pass failed');
        }
        if (!full && !stopped)
          await new Promise<void>((r) => {
            wake = r;
            setTimeout(r, opts.intervalMs ?? 2000);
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

  return { runOnce, start };
}
