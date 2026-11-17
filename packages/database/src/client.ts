import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { DB } from './schema.js';

export interface DbOptions {
  /** Max pooled connections. */
  max?: number;
  /** Server-side statement timeout in ms (defense against runaway queries). */
  statementTimeoutMs?: number;
}

export function createDb(connectionString: string, options: DbOptions = {}): Kysely<DB> {
  const pool = new pg.Pool({
    connectionString,
    max: options.max ?? 10,
    statement_timeout: options.statementTimeoutMs ?? 10_000,
    application_name: 'aicos-api',
  });
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
}
