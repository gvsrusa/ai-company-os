import type pg from 'pg';
import { getCACertificates } from 'node:tls';
import { integrationCsv, NativeReadonlyPostgres } from '@aicos/backend-native';
import {
  DB_QUERY_MAX_BYTES,
  DB_QUERY_ROW_CAP,
  DB_STATEMENT_TIMEOUT_MS,
  INTEGRATION_TIMEOUT_MS,
} from '@aicos/domain';
import { classifyAddress, NetworkRefused, OutboundError, type NetPolicy } from './net.js';

/**
 * Read-only database connector (INT-007). The connection string comes from a secret reference.
 * Every query runs in a READ ONLY transaction with a 5 s statement timeout, a row cap and a byte
 * cap; the statement allow-list (one SELECT/WITH statement) is a usability guard, the read-only
 * transaction the real protection. Verification refuses superuser and BYPASSRLS roles and roles
 * with write privileges on tables, schemas or the database. The host is resolved and checked by
 * the network guard, and the socket connects to the checked address; TLS is required (and
 * verified) except for a loopback database.
 */
export class QueryRefused extends Error {}
export class DatabaseUnavailable extends Error {}

export interface QueryResult {
  columns: string[];
  rows: unknown[][];
  /** More rows existed than the cap. */
  truncated: boolean;
}

export function postgresClientConfig(connectionString: string, address: string): pg.ClientConfig {
  let u: URL;
  try {
    u = new URL(connectionString);
  } catch {
    throw new QueryRefused('the connection string is not a postgres:// URL');
  }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:')
    throw new QueryRefused('the connection string is not a postgres:// URL');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const loopback = classifyAddress(address) === 'loopback';
  const mode = u.searchParams.get('sslmode') ?? (loopback ? 'disable' : 'verify-full');
  if (mode === 'disable' && !loopback)
    throw new QueryRefused(
      'sslmode=disable is allowed only for a database on this host (loopback)',
    );
  // Any TLS mode verifies the server certificate (sslmode=require is treated as verify-full).
  const ssl = mode === 'disable' ? false : { rejectUnauthorized: true, servername: host };
  return {
    host: address,
    port: u.port ? Number(u.port) : 5432,
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: decodeURIComponent(u.pathname.replace(/^\//, '')) || undefined,
    ssl,
    connectionTimeoutMillis: INTEGRATION_TIMEOUT_MS,
    query_timeout: DB_STATEMENT_TIMEOUT_MS + 2000,
    application_name: 'aicos-readonly-connector',
  };
}

let connector: NativeReadonlyPostgres | undefined;
function database() {
  return (connector ??= new NativeReadonlyPostgres(getCACertificates('default')));
}
function check(reply: Awaited<ReturnType<NativeReadonlyPostgres['verify']>>): void {
  switch (reply.failure) {
    case 'query':
      throw new QueryRefused(reply.message);
    case 'network':
      throw new NetworkRefused(reply.message);
    case 'outbound':
      throw new OutboundError(reply.message ?? 'could not resolve the database host', true);
    case 'database':
      throw new DatabaseUnavailable(reply.message);
  }
}
/**
 * Runs one allow-listed statement read-only, bounded by time, rows and bytes. The database
 * serializes each row as JSON and keeps a running total of its size; rows past the byte bound
 * are never sent (their JSON is replaced by NULL server-side), so an oversized result is refused
 * without ever being held in this process.
 */
export async function runReadOnlyQuery(opts: {
  connectionString: string;
  query: string;
  policy: NetPolicy;
  rowCap?: number;
  maxBytes?: number;
}): Promise<QueryResult> {
  const result = await database().query(
    opts.connectionString,
    opts.policy.allowLoopback,
    opts.policy.allowPrivate,
    opts.query,
    opts.rowCap ?? DB_QUERY_ROW_CAP,
    opts.maxBytes ?? DB_QUERY_MAX_BYTES,
  );
  check(result);
  return {
    columns: result.columns,
    rows: result.rows.map((raw) => {
      const row = JSON.parse(raw) as Record<string, unknown>;
      return result.columns.map((name) => row[name] ?? null);
    }),
    truncated: result.truncated,
  };
}

/**
 * Connects and reports who the connector authenticates as. Refuses a superuser or BYPASSRLS role,
 * a member of pg_read_server_files / pg_write_server_files / pg_execute_server_program, and a role
 * that can write: INSERT/UPDATE/DELETE/TRUNCATE on any table or view, CREATE on any
 * schema or on the database. (Sequence USAGE is not counted: nextval is refused by the READ ONLY
 * transaction.)
 */
export async function verifyPostgres(opts: {
  connectionString: string;
  policy: NetPolicy;
}): Promise<{ login: string }> {
  const result = await database().verify(
    opts.connectionString,
    opts.policy.allowLoopback,
    opts.policy.allowPrivate,
  );
  check(result);
  if (result.login === undefined)
    throw new DatabaseUnavailable('the database did not report the connector role');
  return { login: result.login };
}

/** RFC 4180 CSV with a header row. */
export function toCsv(columns: readonly string[], rows: readonly unknown[][]): string {
  const cell = (value: unknown): string => {
    if (value == null) return '';
    return typeof value === 'object' ? (JSON.stringify(value) ?? '') : String(value);
  };
  return integrationCsv([[...columns], ...rows.map((row) => row.map(cell))]);
}
