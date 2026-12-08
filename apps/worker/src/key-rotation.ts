import { ApplicationFailure } from '@temporalio/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { Logger } from 'pino';
import {
  ModelError,
  parseOpenAICompatibleRoute,
  type ModelAdapter,
  type ModelResponse,
  type WorkEnvelope,
} from '@aicos/agent-runtime';
import { withRunTx, type DB } from '@aicos/database';
import { SecretUnavailable, type MasterKeyring } from '@aicos/integrations';
import type { ModelEndpointConfig, ModelRegistry } from './models.js';
import { resolveInTx } from './vault.js';
import { refusalFailure, reserveCall, sendReserved, utcMonthNow, type ChatCall } from './spend.js';

/**
 * Key-group rotation of run and planning model calls (ADR-0225 addendum item 7, migration 0232),
 * the TypeScript worker's twin of `crates/workflows` `key_rotation`.
 *
 * An endpoint with a key group is called through its ordered references instead of its single
 * `credential_ref`. Each reference is tried under its own spend-ledger reservation
 * (`<key>:r<n>`, the same bound), claimed with a `model_key_run_attempts` row in the reserving
 * transaction, before transmission. A definitive 401/403 (refused credential), 404 (not entitled)
 * or 429 (rate limited, backoff from Retry-After) releases only that reservation and tries the
 * next reference; anything that may have been processed (5xx, timeout, transport failure after
 * sending) keeps the reservation and stops. The destination, model and body never change.
 */

export interface KeyReference {
  position: number;
  credentialRef: string;
}

export interface KeyGroup {
  companyId: string;
  groupId: string;
  revision: number;
  endpointId: string;
  endpointVersion: number;
  /** Enabled members not in a rate-limit backoff, in group order. */
  references: KeyReference[];
  anyEnabled: boolean;
}

export interface KeyRotation {
  group: KeyGroup;
  /** The endpoint's adapter with one reference's credential. */
  adapterFor(credential: string): ModelAdapter;
  /** Resolve one reference in the run's scope: its value and the secret's version, or why not. */
  resolve(
    credentialRef: string,
  ): Promise<{ credential: string; revision: number | null } | { refused: string }>;
}

/** Same bounds as `aicos_models::key_group` (1 s – 1 h, default 60 s). */
export const MAX_BACKOFF_SECS = 3600;
export const DEFAULT_BACKOFF_SECS = 60;
export function backoffSecs(retryAfter: string | undefined): number {
  const t = retryAfter?.trim();
  if (!t || !/^\d+$/.test(t)) return DEFAULT_BACKOFF_SECS;
  return Math.min(MAX_BACKOFF_SECS, Math.max(1, Number(t)));
}

export type Disposition =
  | 'ok'
  | 'invalidCredential'
  | 'notEntitled'
  | 'rateLimited'
  | 'failed'
  | 'unreachable'
  | 'ambiguous'
  | 'refused';

/** How a failed call through one reference ends that attempt, and whether to try the next. */
export function outcome(e: unknown): {
  disposition: Disposition;
  code: string;
  reservation: 'released' | 'kept';
  rotate: boolean;
} {
  if (e instanceof ModelError && e.delivery === 'refused') {
    const s = e.status;
    if (s === 401 || s === 403)
      return {
        disposition: 'invalidCredential',
        code: 'credential_refused',
        reservation: 'released',
        rotate: true,
      };
    if (s === 404)
      return {
        disposition: 'notEntitled',
        code: 'model_not_entitled',
        reservation: 'released',
        rotate: true,
      };
    if (s === 429)
      return {
        disposition: 'rateLimited',
        code: 'rate_limited',
        reservation: 'released',
        rotate: true,
      };
    return {
      disposition: 'failed',
      code: s !== undefined && s >= 300 && s < 400 ? 'redirected' : 'http_status',
      reservation: 'released',
      rotate: false,
    };
  }
  if (e instanceof ModelError && e.delivery === 'not_sent')
    return {
      disposition: 'unreachable',
      code: 'unreachable',
      reservation: 'released',
      rotate: false,
    };
  return { disposition: 'ambiguous', code: 'provider_error', reservation: 'kept', rotate: false };
}

/**
 * The key group of an `openai-compatible:<alias>:<model>` route's endpoint, or null when it has
 * none (the single `credential_ref` path applies unchanged). RLS (0232) limits this to endpoints
 * the current run names.
 */
export async function loadKeyGroup(
  trx: Transaction<DB>,
  companyId: string,
  route: string,
): Promise<KeyGroup | null> {
  const compatible = parseOpenAICompatibleRoute(route);
  if (!compatible) return null;
  const g = (
    await sql<{ gid: string; revision: number; eid: string; version: number; now: string }>`
      SELECT g.id::text AS gid, g.revision, e.id::text AS eid, e.version,
             extract(epoch FROM now())::bigint AS now
        FROM model_endpoints e JOIN model_key_groups g
          ON g.tenant_id = e.tenant_id AND g.company_id = e.company_id AND g.endpoint_id = e.id
       WHERE e.company_id = ${companyId}::uuid AND e.alias = ${compatible.alias}`.execute(trx)
  ).rows[0];
  if (!g) return null;
  const members = (
    await sql<{
      position: number;
      credential_ref: string;
      enabled: boolean;
      backoff: string | null;
    }>`
      SELECT m.position, m.credential_ref, m.enabled,
             extract(epoch FROM b.backoff_until)::bigint AS backoff
        FROM model_key_group_members m
        LEFT JOIN auth.model_key_backoffs(${g.gid}::uuid) b ON b.credential_ref = m.credential_ref
       WHERE m.group_id = ${g.gid}::uuid AND m.group_revision = ${g.revision}
       ORDER BY m.position`.execute(trx)
  ).rows;
  const now = Number(g.now);
  return {
    companyId,
    groupId: g.gid,
    revision: g.revision,
    endpointId: g.eid,
    endpointVersion: g.version,
    references: members
      .filter((m) => m.enabled && !(m.backoff !== null && Number(m.backoff) > now))
      .map((m) => ({ position: m.position, credentialRef: m.credential_ref })),
    anyEnabled: members.some((m) => m.enabled),
  };
}

/** The secret's version of a `vault:` reference, read in the run's scope. */
export async function secretRevision(
  trx: Transaction<DB>,
  companyId: string,
  credentialRef: string,
): Promise<number | null> {
  const r = await sql<{ version: number }>`
    SELECT version FROM tenant_secrets
     WHERE company_id = ${companyId}::uuid AND name = ${credentialRef.replace(/^vault:/, '')}`.execute(
    trx,
  );
  return r.rows[0]?.version ?? null;
}

const unavailable = (transient: boolean, message: string) =>
  new ModelError(message, transient, 'not_sent');

class MonthEnded extends Error {}

/** A call through an endpoint's key group; see the module comment. */
export async function rotatingChat(
  db: Kysely<DB>,
  env: WorkEnvelope,
  log: Logger,
  a: ChatCall,
  keys: KeyRotation,
): Promise<{ res: ModelResponse; costMicros: number }> {
  const { group } = keys;
  if (group.references.length === 0)
    throw unavailable(
      group.anyEnabled,
      group.anyEnabled
        ? "every key of this endpoint's key group is rate-limited; no call was made"
        : "every key of this endpoint's key group is disabled; no call was made",
    );
  const base = {
    tenant: env.tenantId,
    company: group.companyId,
    run: env.runId,
    group: group.groupId,
    revision: group.revision,
    endpoint: group.endpointId,
    endpointVersion: group.endpointVersion,
    route: a.route,
    callKey: a.key,
  };
  let last: unknown;
  for (const [i, ref] of group.references.entries()) {
    const sequence = i + 1;
    const resolved = await keys.resolve(ref.credentialRef);
    if ('refused' in resolved) {
      await withRunTx(db, env, (trx) =>
        sql`INSERT INTO model_key_run_attempts (tenant_id, company_id, run_id, group_id,
              group_revision, endpoint_id, endpoint_version, route, call_key, sequence, position,
              credential_ref, state, disposition, code, reservation, finished_at)
            VALUES (${base.tenant}::uuid, ${base.company}::uuid, ${base.run}::uuid,
              ${base.group}::uuid, ${base.revision}, ${base.endpoint}::uuid, ${base.endpointVersion},
              ${base.route}, ${base.callKey}, ${sequence}, ${ref.position}, ${ref.credentialRef},
              'finished', 'refused', 'credential_unavailable', 'none', now())`.execute(trx),
      );
      last = unavailable(
        false,
        `key ${ref.credentialRef} of this endpoint's key group could not be used: ${resolved.refused}`,
      );
      continue;
    }
    const adapter = keys.adapterFor(resolved.credential);
    const call: ChatCall = { ...a, key: `${a.key}:r${sequence}`, adapter };
    // Reserve and claim together; a reservation dated in a UTC month that already ended is
    // rolled back (never committed, never sent) and authorized again.
    let attemptId: string | undefined;
    for (let tries = 0; tries < 2 && attemptId === undefined; tries++) {
      try {
        const auth = await reserveCall(db, env, call, async (trx, reserved) => {
          if (reserved.month !== utcMonthNow()) throw new MonthEnded();
          const row = await sql<{ id: string }>`
            INSERT INTO model_key_run_attempts (tenant_id, company_id, run_id, group_id,
              group_revision, endpoint_id, endpoint_version, route, call_key, sequence, position,
              credential_ref, credential_revision, spend_key, state, reservation)
            VALUES (${base.tenant}::uuid, ${base.company}::uuid, ${base.run}::uuid,
              ${base.group}::uuid, ${base.revision}, ${base.endpoint}::uuid, ${base.endpointVersion},
              ${base.route}, ${base.callKey}, ${sequence}, ${ref.position}, ${ref.credentialRef},
              ${resolved.revision}, ${`${base.run}:${call.key}`}, 'claimed', 'held')
            RETURNING id::text AS id`.execute(trx);
          attemptId = row.rows[0]?.id;
          if (attemptId === undefined) throw new Error('the key attempt was not recorded');
        });
        if (auth.result.outcome !== 'reserved') throw refusalFailure(auth.result, a.route);
      } catch (e) {
        attemptId = undefined;
        if (!(e instanceof MonthEnded)) throw e;
      }
    }
    if (attemptId === undefined)
      throw ApplicationFailure.nonRetryable(
        'the call could not be authorized within one UTC month; no call was made',
        'SpendAuthorizationRefused',
      );
    const finish = async (
      disposition: Disposition,
      code: string | null,
      reservation: string,
      e?: unknown,
    ) => {
      const backoff =
        disposition === 'rateLimited'
          ? backoffSecs(e instanceof ModelError ? e.retryAfter : undefined)
          : null;
      const status = e instanceof ModelError ? (e.status ?? null) : null;
      try {
        await withRunTx(db, env, (trx) =>
          sql`UPDATE model_key_run_attempts
                 SET state = 'finished', disposition = ${disposition}, code = ${code},
                     reservation = ${reservation}, http_status = ${status},
                     retry_after_until = now() + make_interval(secs => ${backoff}::double precision),
                     finished_at = now()
               WHERE id = ${attemptId}::uuid AND state = 'claimed'`.execute(trx),
        );
      } catch (err) {
        log.warn({ err, runId: env.runId }, 'model key attempt not recorded');
      }
    };
    try {
      const out = await sendReserved(db, env, log, call.key, call);
      await finish('ok', null, 'settled');
      return out;
    } catch (e) {
      if (!(e instanceof ModelError)) throw e;
      const o = outcome(e);
      await finish(o.disposition, o.code, o.reservation, e);
      last = e;
      if (!o.rotate || a.request.signal?.aborted) break;
    }
  }
  throw last ?? unavailable(false, 'no key of the group was tried');
}

/** The rotation of one route's key group in a run's scope (both run and planning activities). */
export function keyRotation(
  group: KeyGroup,
  deps: {
    db: Kysely<DB>;
    secretKeyring?: MasterKeyring | null;
    log: Logger;
    modelFor: ModelRegistry;
  },
  env: WorkEnvelope,
  route: string,
  endpoint: ModelEndpointConfig,
): KeyRotation {
  return {
    group,
    adapterFor: (credential) =>
      deps.modelFor(route, { tenantId: env.tenantId, endpoint, credential }),
    resolve: (credentialRef) =>
      withRunTx(deps.db, env, async (trx) => {
        try {
          const credential = await resolveInTx(
            trx,
            { db: deps.db, keyring: deps.secretKeyring ?? null, log: deps.log },
            credentialRef,
            env.tenantId,
            group.companyId,
          );
          return {
            credential,
            revision: await secretRevision(trx, group.companyId, credentialRef),
          };
        } catch (e) {
          if (e instanceof SecretUnavailable) return { refused: e.message };
          throw e;
        }
      }),
  };
}
