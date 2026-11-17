import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import type { DB } from './schema.js';

export interface DbOptions {
  /** Max pooled connections. */
  max?: number;
  /** Server-side statement timeout in ms (defense against runaway queries). */
  statementTimeoutMs?: number;
  /** Observes connections the server dropped while idle (they are discarded, not reused). */
  onIdleError?: (e: Error) => void;
}

const DATE_OID = 1082;
/** `date` columns stay ISO calendar strings (YYYY-MM-DD); pg would build local-midnight Dates. */
const types = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
    oid === DATE_OID && format !== 'binary'
      ? (v: string) => v
      : pg.types.getTypeParser(oid, format as 'text')) as typeof pg.types.getTypeParser,
};

export function createDb(connectionString: string, options: DbOptions = {}): Kysely<DB> {
  const pool = new pg.Pool({
    connectionString,
    max: options.max ?? 10,
    statement_timeout: options.statementTimeoutMs ?? 10_000,
    application_name: 'aicos-api',
    types,
  });
  // An idle client dropped by the server (restart, failover) emits 'error' on the pool. Unhandled,
  // that event kills the process; the pool already discards the client and reconnects on demand.
  pool.on('error', (e) => options.onIdleError?.(e));
  const db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  pools.set(db, pool);
  return db;
}

const pools = new WeakMap<Kysely<DB>, pg.Pool>();

export interface PoolStats {
  /** Open connections (busy + idle). */
  total: number;
  idle: number;
  /** Queries waiting for a connection. */
  waiting: number;
  max: number;
}

/** Connection pool numbers for metrics (NFR-008); null for a Kysely not made by createDb. */
export function poolStats(db: Kysely<DB>): PoolStats | null {
  const p = pools.get(db);
  return p
    ? { total: p.totalCount, idle: p.idleCount, waiting: p.waitingCount, max: p.options.max ?? 10 }
    : null;
}

export type HeartbeatComponent = 'outbox_relay' | 'reconciliation_scheduler';

/**
 * Records a platform loop's successful pass (auth.record_heartbeat, migration 0027) at most once
 * per `minIntervalMs`, so a loop that runs every few seconds does not write on every pass.
 * Failures are reported to `onError` and never stop the loop.
 */
export function heartbeat(
  db: Kysely<DB>,
  component: HeartbeatComponent,
  onError: (e: unknown) => void,
  minIntervalMs = 15_000,
): () => Promise<void> {
  let last = 0;
  return async () => {
    const now = Date.now();
    if (now - last < minIntervalMs) return;
    try {
      await sql`SELECT auth.record_heartbeat(${component})`.execute(db);
      last = now;
    } catch (e) {
      onError(e);
    }
  };
}
