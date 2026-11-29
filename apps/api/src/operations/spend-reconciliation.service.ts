import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { Logger } from 'pino';
import type {
  SpendReconciliation,
  SpendReconciliationPreview,
  SpendReconciliationRequest,
  SPEND_RECONCILIATION_UNMATCHED,
} from '@aicos/contracts';
import {
  ModelError,
  parseOpenAICompatibleRoute,
  retrieveChatCompletionUsage,
  sameModel,
  type ProviderUsageRecord,
} from '@aicos/agent-runtime';
import { DomainError, isLoopbackEndpointUrl, usdFromMicros } from '@aicos/domain';
import {
  isUniqueViolation,
  withTenantTx,
  type DB as Schema,
  type TenantScope,
} from '@aicos/database';
import { DB, ENV, LOGGER, SECRET_STORE } from '../tokens.js';
import type { Env } from '../config/env.js';
import type { SecretStore } from '../secrets/secret-store.js';
import { recordChange } from '../audit/record.js';
import type { ActorCtx } from '../common/actor-tx.js';

type Trx = Transaction<Schema>;
type Preview = z.infer<typeof SpendReconciliationPreview>;
type Unmatched = (typeof SPEND_RECONCILIATION_UNMATCHED)[number];

/** How long the provider is given to answer a record lookup. */
const LOOKUP_TIMEOUT_MS = 10_000;
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');

interface Loaded {
  res: {
    id: string;
    company_id: string;
    month: string;
    state: 'held' | 'settled' | 'released' | 'ambiguous';
    route: string;
    endpoint_version: number | null;
    prompt_rate: string;
    completion_rate: string;
    prompt_bound: string | null;
    output_bound: string | null;
    reserved: string;
    provider_response_id: string | null;
  };
  endpoint: {
    id: string;
    alias: string;
    base_url: string;
    credential_ref: string | null;
    version: number;
    store_completions: boolean;
  } | null;
  limit: { limit: number; settled: number; held: number } | null;
  reconciliation: ReconciliationRow | null;
}

interface ReconciliationRow {
  id: string;
  month: string;
  route: string;
  endpoint_version: number | null;
  provider_response_id: string;
  provider_model: string;
  prompt_tokens: string;
  completion_tokens: string;
  reserved_micros: string;
  settled_micros: string;
  exceeded_bound: boolean;
  reconciled_by: string;
  created_at: Date;
}

/** ceil((P × promptRate + C × completionRate) / 1000), exactly (the ledger's arithmetic). */
function charge(p: number, c: number, promptRate: string, completionRate: string): bigint {
  const n = BigInt(p) * BigInt(promptRate) + BigInt(c) * BigInt(completionRate);
  return (n + 999n) / 1000n;
}

const MESSAGES: Record<Unmatched, string> = {
  not_ambiguous: 'Only a hold whose call may have been billed (ambiguous) can be reconciled.',
  unsupported_route:
    'This route has no provider whose usage records can be read back; the hold stays in full.',
  no_provider_response:
    'No answer arrived for this call (for example, it timed out before the provider responded), so there is no provider response id to match a usage record to. The hold stays in full.',
  endpoint_changed:
    'The model endpoint was changed or removed after this call was authorized, so a record read from it now cannot be attributed to the call. The hold stays in full.',
  endpoint_unavailable:
    "The endpoint's credential cannot be used, or the endpoint may not be reached from here. The hold stays in full.",
  provider_unavailable:
    'The provider could not be asked for its usage record. The hold stays in full; try again later.',
  provider_record_not_found:
    'The provider has no usage record for this response (it did not retain the answer). The hold stays in full.',
  provider_record_unusable: "The provider's record is not usable evidence. The hold stays in full.",
  model_mismatch:
    "The provider's record is for a different model than this call's route. The hold stays in full.",
};

/**
 * Settling ambiguous model-spend holds from the provider's own usage record (ADR-0083). The
 * evidence is read from the endpoint the call was authorized on, by the response id the worker
 * captured for that attempt; usage is never taken from the request. The provider is asked
 * outside any database transaction; the settlement itself runs in the ledger function, which
 * locks the original month and the reservation and settles exactly once.
 */
@Injectable()
export class SpendReconciliationService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(ENV) private readonly env: Env,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
    @Inject(LOGGER) private readonly log: Logger,
  ) {}

  private async load(trx: Trx, projectId: string, reservationId: string): Promise<Loaded> {
    const project = await trx
      .selectFrom('projects')
      .select('id')
      .where('id', '=', projectId)
      .executeTakeFirst();
    if (!project) throw notFound();
    const r = await sql<Loaded['res']>`
      SELECT x.id, x.company_id, to_char(x.month, 'YYYY-MM') AS month, x.state, x.route,
             x.endpoint_version, x.prompt_per_1k_micros::text AS prompt_rate,
             x.completion_per_1k_micros::text AS completion_rate,
             x.prompt_token_bound::text AS prompt_bound, x.output_token_bound::text AS output_bound,
             x.reserved_micros::text AS reserved, x.provider_response_id
        FROM model_spend_reservations x
       WHERE x.id = ${reservationId} AND x.project_id = ${projectId}`.execute(trx);
    const res = r.rows[0];
    if (!res) throw notFound();
    const route = parseOpenAICompatibleRoute(res.route);
    const endpoint = route
      ? ((await trx
          .selectFrom('model_endpoints')
          .select(['id', 'alias', 'base_url', 'credential_ref', 'version', 'store_completions'])
          .where('company_id', '=', res.company_id)
          .where('alias', '=', route.alias)
          .executeTakeFirst()) ?? null)
      : null;
    const l = await sql<{ limit: string; settled: string; held: string }>`
      SELECT l.limit_micros::text AS limit, coalesce(m.settled_micros, 0)::text AS settled,
             coalesce(m.held_micros, 0)::text AS held
        FROM project_spend_limits l
        LEFT JOIN project_spend_months m
          ON m.project_id = l.project_id AND m.month = ${`${res.month}-01`}::date
       WHERE l.project_id = ${projectId} AND l.effective_month <= ${`${res.month}-01`}::date`.execute(
      trx,
    );
    const lr = l.rows[0];
    return {
      res,
      endpoint,
      limit: lr
        ? { limit: Number(lr.limit), settled: Number(lr.settled), held: Number(lr.held) }
        : null,
      reconciliation: await this.reconciliationOf(trx, reservationId),
    };
  }

  private async reconciliationOf(trx: Trx, reservationId: string) {
    const r = await sql<ReconciliationRow>`
      SELECT c.id, to_char(c.month, 'YYYY-MM') AS month, c.route, c.endpoint_version,
             c.provider_response_id, c.provider_model, c.prompt_tokens::text AS prompt_tokens,
             c.completion_tokens::text AS completion_tokens, c.reserved_micros::text AS reserved_micros,
             c.settled_micros::text AS settled_micros, c.exceeded_bound, c.reconciled_by, c.created_at
        FROM model_spend_reconciliations c WHERE c.reservation_id = ${reservationId}`.execute(trx);
    return r.rows[0] ?? null;
  }

  /** The provider record for the attempt, or why there is none. Never inside a transaction. */
  private async evidence(
    scope: TenantScope,
    l: Loaded,
  ): Promise<{ record: ProviderUsageRecord } | { code: Unmatched; message: string }> {
    const unmatched = (code: Unmatched, detail?: string) => ({
      code,
      message: detail ? `${MESSAGES[code]} (${detail})` : MESSAGES[code],
    });
    const { res, endpoint } = l;
    if (res.state !== 'ambiguous') return unmatched('not_ambiguous', `this hold is ${res.state}`);
    const route = parseOpenAICompatibleRoute(res.route);
    if (!route) return unmatched('unsupported_route');
    if (!res.provider_response_id) return unmatched('no_provider_response');
    if (!endpoint || endpoint.version !== res.endpoint_version)
      return unmatched('endpoint_changed');
    if (isLoopbackEndpointUrl(endpoint.base_url) && !this.env.LOOPBACK_MODELS)
      return unmatched('endpoint_unavailable');
    let apiKey: string | undefined;
    if (endpoint.credential_ref)
      try {
        apiKey = await this.secrets.resolve(endpoint.credential_ref, {
          tenantId: scope.tenantId,
          companyId: res.company_id,
          at: { scope },
        });
      } catch (e) {
        this.log.warn({ err: e, reservationId: res.id }, 'reconciliation credential unavailable');
        return unmatched('endpoint_unavailable');
      }
    let found;
    try {
      found = await retrieveChatCompletionUsage({
        baseUrl: endpoint.base_url,
        apiKey,
        id: res.provider_response_id,
        timeoutMs: LOOKUP_TIMEOUT_MS,
      });
    } catch (e) {
      if (!(e instanceof ModelError)) throw e;
      return unmatched('provider_unavailable', e.message);
    }
    // The endpoint is at the call's frozen version, so its receipt setting is the one the call
    // was sent with (ADR-0088).
    if (found.kind === 'not_found')
      return unmatched(
        'provider_record_not_found',
        endpoint.store_completions
          ? 'the call asked the provider to store it (store: true), but the provider retained nothing'
          : 'this endpoint does not ask the provider to store completions; an owner or admin can turn on stored completion receipts for later calls',
      );
    if (found.kind === 'unusable') return unmatched('provider_record_unusable', found.reason);
    if (!sameModel(route.model, found.record.model))
      return unmatched('model_mismatch', `${found.record.model}, not ${route.model}`);
    return { record: found.record };
  }

  private view(l: Loaded, projectId: string, ev: Awaited<ReturnType<typeof this.evidence>>) {
    const { res, endpoint } = l;
    const reserved = BigInt(res.reserved);
    const base: Preview = {
      reservationId: res.id,
      projectId,
      month: res.month,
      state: res.state,
      route: res.route,
      reservedMicros: Number(reserved),
      providerResponseId: res.provider_response_id,
      matched: false,
      unmatched: null,
      endpoint:
        endpoint && endpoint.version === res.endpoint_version
          ? { alias: endpoint.alias, baseUrl: endpoint.base_url, version: endpoint.version }
          : null,
      tariff: {
        promptPer1kMicros: Number(res.prompt_rate),
        completionPer1kMicros: Number(res.completion_rate),
        promptTokenBound: res.prompt_bound === null ? null : Number(res.prompt_bound),
        outputTokenBound: res.output_bound === null ? null : Number(res.output_bound),
      },
      usage: null,
      settlement: null,
      available: null,
    };
    if ('code' in ev) return { ...base, unmatched: ev };
    const r = ev.record;
    const settled = charge(
      r.promptTokens,
      r.completionTokens,
      res.prompt_rate,
      res.completion_rate,
    );
    const exceeded =
      res.prompt_bound !== null &&
      res.output_bound !== null &&
      (BigInt(r.promptTokens) > BigInt(res.prompt_bound) ||
        BigInt(r.completionTokens) > BigInt(res.output_bound) ||
        settled > reserved);
    const lim = l.limit;
    return {
      ...base,
      matched: true,
      usage: {
        providerResponseId: r.id,
        providerModel: r.model,
        createdAt: r.created === null ? null : new Date(r.created * 1000).toISOString(),
        promptTokens: r.promptTokens,
        completionTokens: r.completionTokens,
      },
      settlement: {
        settledMicros: Number(settled),
        availableChangeMicros: Number(reserved - settled),
        exceededBound: exceeded,
      },
      available: lim
        ? {
            limitMicros: lim.limit,
            beforeMicros: Math.max(0, lim.limit - lim.settled - lim.held),
            afterMicros: Math.max(
              0,
              lim.limit - (lim.settled + Number(settled)) - (lim.held - Number(reserved)),
            ),
          }
        : null,
    } satisfies Preview;
  }

  /** What settling the hold would do, from the provider record matched to its attempt. */
  async preview(scope: TenantScope, projectId: string, reservationId: string): Promise<Preview> {
    const l = await withTenantTx(this.db, scope, (trx) => this.load(trx, projectId, reservationId));
    return this.view(l, projectId, await this.evidence(scope, l));
  }

  /**
   * Settles the hold once from the provider record (read again now), in its original month.
   * A replay returns the first reconciliation and records nothing new.
   */
  async reconcile(
    ctx: ActorCtx,
    projectId: string,
    reservationId: string,
    input: z.infer<typeof SpendReconciliationRequest>,
  ): Promise<z.infer<typeof SpendReconciliation>> {
    const l = await withTenantTx(this.db, ctx.scope, (trx) =>
      this.load(trx, projectId, reservationId),
    );
    if (l.reconciliation) return this.replay(l.reconciliation, reservationId, projectId, input);
    if (l.res.provider_response_id && l.res.provider_response_id !== input.providerResponseId)
      throw new DomainError(
        'spend_reconciliation_conflict',
        'The confirmed provider response id is not the one recorded for this call. Reload and review the record again.',
        { reason: 'response_mismatch' },
      );
    const ev = await this.evidence(ctx.scope, l);
    if ('code' in ev) {
      if (ev.code === 'not_ambiguous')
        throw new DomainError('conflict', ev.message, { reason: ev.code });
      throw new DomainError('spend_reconciliation_unmatched', ev.message, { reason: ev.code });
    }
    const record = ev.record;
    const endpointId = l.endpoint?.id;
    if (!endpointId)
      throw new DomainError('spend_reconciliation_unmatched', MESSAGES.endpoint_changed);
    try {
      return await withTenantTx(this.db, ctx.scope, async (trx) => {
        // The record was read from this endpoint version; it must still be the frozen one.
        const ep = await trx
          .selectFrom('model_endpoints')
          .select('version')
          .where('id', '=', endpointId)
          .forShare()
          .executeTakeFirst();
        const out = await sql<{ r: Record<string, unknown> }>`
          SELECT auth.model_spend_reconcile(${reservationId}::uuid, ${record.id}, ${record.model},
            ${record.promptTokens}::bigint, ${record.completionTokens}::bigint,
            ${ep?.version ?? null}::integer) AS r`.execute(trx);
        const outcome = String(out.rows[0]?.r.outcome ?? 'not_found');
        if (outcome === 'settled' || outcome === 'already_reconciled') {
          const row = await this.reconciliationOf(trx, reservationId);
          if (!row) throw new Error('the reconciliation was not recorded');
          const view = this.toView(row, reservationId, projectId, outcome);
          if (outcome === 'settled')
            await recordChange(trx, {
              tenantId: ctx.scope.tenantId,
              actorId: ctx.scope.userId,
              correlationId: ctx.correlationId,
              action: 'model_spend.reconciled',
              resourceType: 'project',
              resourceId: projectId,
              metadata: {
                reservationId,
                reconciliationId: view.reconciliationId,
                month: view.month,
                route: view.route,
                endpointVersion: view.endpointVersion,
                providerResponseId: view.providerResponseId,
                providerModel: view.providerModel,
                promptTokens: view.promptTokens,
                completionTokens: view.completionTokens,
                reservedMicros: view.reservedMicros,
                settledMicros: view.settledMicros,
                exceededBound: view.exceededBound,
              },
              event: {
                type: 'ModelSpendReconciled',
                version: 1,
                payload: {
                  companyId: l.res.company_id,
                  projectId,
                  reservationId,
                  reconciliationId: view.reconciliationId,
                  month: view.month,
                  settledMicros: view.settledMicros,
                  reservedMicros: view.reservedMicros,
                },
              },
            });
          return view;
        }
        throw this.refusal(outcome, out.rows[0]?.r ?? {});
      });
    } catch (e) {
      if (isUniqueViolation(e))
        throw new DomainError(
          'spend_reconciliation_conflict',
          'This provider response already settled another call; a receipt settles one call only.',
          { reason: 'receipt_reused' },
        );
      throw e;
    }
  }

  private replay(
    row: ReconciliationRow,
    reservationId: string,
    projectId: string,
    input: z.infer<typeof SpendReconciliationRequest>,
  ) {
    if (row.provider_response_id !== input.providerResponseId)
      throw new DomainError(
        'spend_reconciliation_conflict',
        `This hold was already settled from provider response ${row.provider_response_id}.`,
        { reason: 'conflicting_usage', reconciliationId: row.id },
      );
    return this.toView(row, reservationId, projectId, 'already_reconciled');
  }

  private refusal(outcome: string, r: Record<string, unknown>): DomainError {
    switch (outcome) {
      case 'not_found':
        return notFound();
      case 'already_settled':
        return new DomainError(
          'conflict',
          `The worker settled this call from the same provider usage first (${usdFromMicros(Number(r.settledMicros ?? 0))}); nothing changed.`,
          { reason: outcome },
        );
      case 'not_ambiguous':
        return new DomainError(
          'conflict',
          `Only an ambiguous hold can be reconciled; this one is ${String(r.state ?? 'not ambiguous')}.`,
          { reason: outcome },
        );
      case 'no_response_id':
        return new DomainError('spend_reconciliation_unmatched', MESSAGES.no_provider_response, {
          reason: 'no_provider_response',
        });
      case 'endpoint_changed':
        return new DomainError('spend_reconciliation_conflict', MESSAGES.endpoint_changed, {
          reason: outcome,
        });
      case 'receipt_reused':
        return new DomainError(
          'spend_reconciliation_conflict',
          'This provider response already belongs to another call; a receipt settles one call only.',
          { reason: outcome },
        );
      case 'response_mismatch':
        return new DomainError(
          'spend_reconciliation_conflict',
          'The provider response is not the one recorded for this call.',
          { reason: outcome },
        );
      case 'conflicting_usage':
        return new DomainError(
          'spend_reconciliation_conflict',
          'This call was already settled with different usage; the provider record conflicts with it and nothing changed.',
          { reason: outcome },
        );
      default:
        return new DomainError('conflict', `The hold could not be reconciled (${outcome}).`);
    }
  }

  private toView(
    row: ReconciliationRow,
    reservationId: string,
    projectId: string,
    outcome: 'settled' | 'already_reconciled',
  ): z.infer<typeof SpendReconciliation> {
    return {
      reconciliationId: row.id,
      reservationId,
      projectId,
      outcome,
      month: row.month,
      route: row.route,
      endpointVersion: row.endpoint_version,
      providerResponseId: row.provider_response_id,
      providerModel: row.provider_model,
      promptTokens: Number(row.prompt_tokens),
      completionTokens: Number(row.completion_tokens),
      reservedMicros: Number(row.reserved_micros),
      settledMicros: Number(row.settled_micros),
      exceededBound: row.exceeded_bound,
      reconciledBy: row.reconciled_by,
      createdAt: new Date(row.created_at).toISOString(),
    };
  }
}
