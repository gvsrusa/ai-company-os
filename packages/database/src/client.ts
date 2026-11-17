import { Kysely, PostgresDialect } from 'kysely';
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

export function createDb(connectionString: string, options: DbOptions = {}): Kysely<DB> {
  const pool = new pg.Pool({
    connectionString,
    max: options.max ?? 10,
    statement_timeout: options.statementTimeoutMs ?? 10_000,
    application_name: 'aicos-api',
  });
  // An idle client dropped by the server (restart, failover) emits 'error' on the pool. Unhandled,
  // that event kills the process; the pool already discards the client and reconnects on demand.
  pool.on('error', (e) => options.onIdleError?.(e));
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
}
