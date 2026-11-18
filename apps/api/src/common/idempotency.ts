import { createHash } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import { DomainError } from '@aicos/domain';
import { isUniqueViolation, withUserTx, type DB } from '@aicos/database';

export interface StoredResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface IdempotencyInput {
  userId: string;
  key: string | undefined;
  method: string;
  path: string;
  /** Tenant context of the request (null for tenant creation); part of the replay identity. */
  tenantId: string | null;
  body: unknown;
  /**
   * What is kept for replays, when the response carries a one-time secret that must not be
   * stored (e.g. a pool token): a replay then answers with the redacted body.
   */
  stored?: (body: Record<string, unknown>) => Record<string, unknown>;
  /**
   * Narrows the key space below the user: callers sharing one principal (deployed applications
   * acting as the tenant's service principal) each get their own keys, so one application can
   * neither replay nor block another's.
   */
  keyScope?: string;
}

const KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

/** Stable hash of the semantically relevant request (method, path, canonical JSON body). */
export function requestHash(method: string, path: string, body: unknown): string {
  return createHash('sha256')
    .update(`${method.toUpperCase()} ${path}\n${canonicalJson(body)}`)
    .digest('hex');
}

function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

async function findPrior(
  trx: Transaction<DB>,
  userId: string,
  key: string,
  hash: string,
): Promise<StoredResponse | null> {
  const prior = await trx
    .selectFrom('idempotency_keys')
    .select(['request_hash', 'status_code', 'response_body'])
    .where('user_id', '=', userId)
    .where('key', '=', key)
    .executeTakeFirst();
  if (!prior) return null;
  if (prior.request_hash !== hash) {
    throw new DomainError(
      'idempotency_key_reuse',
      'Idempotency-Key was already used with a different request.',
    );
  }
  return { status: prior.status_code, body: prior.response_body as Record<string, unknown> };
}

/**
 * Executes a create at most once per (user, Idempotency-Key) (SAD §8.3, ADR-0019).
 * The stored response is written in the same transaction as the side effect. Duplicates are
 * serialized by a transaction-scoped advisory lock on (user, key) and answered from the record.
 */
export async function runIdempotent(
  db: Kysely<DB>,
  tx: <T>(fn: (trx: Transaction<DB>) => Promise<T>) => Promise<T>,
  input: IdempotencyInput,
  exec: (trx: Transaction<DB>) => Promise<StoredResponse>,
): Promise<StoredResponse> {
  const { key: raw, userId } = input;
  if (raw === undefined) return tx(exec);
  if (!KEY_PATTERN.test(raw)) {
    throw new DomainError(
      'validation_failed',
      'Idempotency-Key must be 8-128 characters of [A-Za-z0-9._:-].',
      {
        errors: [{ path: 'Idempotency-Key', message: 'invalid format' }],
      },
    );
  }
  const key = input.keyScope
    ? `svc.${createHash('sha256').update(`${input.keyScope}\n${raw}`).digest('base64url')}`
    : raw;
  // Paths contain only fixed segments and UUIDs, so lowercasing is a canonical form.
  const hash = requestHash(
    input.method,
    `${input.tenantId ?? '-'}:${input.path.toLowerCase()}`,
    input.body,
  );
  try {
    return await tx(async (trx) => {
      // Serialize requests sharing (user, key): a concurrent duplicate waits here until the first
      // commits, then replays its stored response instead of failing on a unique constraint.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`idem:${userId}:${key}`}, 0))`.execute(
        trx,
      );
      const prior = await findPrior(trx, userId, key, hash);
      if (prior) return prior;
      const res = await exec(trx);
      await trx
        .insertInto('idempotency_keys')
        .values({
          user_id: userId,
          key,
          method: input.method.toUpperCase(),
          path: input.path,
          request_hash: hash,
          status_code: res.status,
          response_body: JSON.stringify(input.stored ? input.stored(res.body) : res.body),
        })
        .execute();
      return res;
    });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    const prior = await withUserTx(db, userId, (trx) => findPrior(trx, userId, key, hash));
    if (prior) return prior;
    throw e;
  }
}

/**
 * Read-only replay check before expensive work outside the transaction (e.g. rendering): returns
 * the stored response for (user, key) if this request was already completed, null otherwise.
 * runIdempotent still serializes and re-checks, so a race only costs repeated work.
 */
export async function priorIdempotent(
  db: Kysely<DB>,
  input: IdempotencyInput,
): Promise<StoredResponse | null> {
  const { key, userId } = input;
  if (key === undefined || !KEY_PATTERN.test(key)) return null;
  const hash = requestHash(
    input.method,
    `${input.tenantId ?? '-'}:${input.path.toLowerCase()}`,
    input.body,
  );
  return withUserTx(db, userId, (trx) => findPrior(trx, userId, key, hash));
}
