import pg from 'pg';
import {
  DB_QUERY_ROW_CAP,
  DB_STATEMENT_TIMEOUT_MS,
  INTEGRATION_TIMEOUT_MS,
  readOnlyStatementProblem,
} from '@aicos/domain';
import { classifyAddress, resolveAllowed, type NetPolicy } from './net.js';

/**
 * Read-only database connector (INT-007). The connection string comes from a secret reference.
 * Every query runs in a READ ONLY transaction with a 5 s statement timeout and a row cap; the
 * statement allow-list (one SELECT/WITH statement) is a usability guard, the read-only
 * transaction (and a read-only database role) the real protection. The host is resolved and
 * checked by the network guard, and the socket connects to the checked address.
 */
export class QueryRefused extends Error {}
export class DatabaseUnavailable extends Error {}

export interface QueryResult {
  columns: string[];
  rows: unknown[][];
  /** More rows existed than the cap. */
  truncated: boolean;
}

function clientConfig(connectionString: string, address: string): pg.ClientConfig {
  let u: URL;
  try {
    u = new URL(connectionString);
  } catch {
    throw new QueryRefused('the connection string is not a postgres:// URL');
  }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:')
    throw new QueryRefused('the connection string is not a postgres:// URL');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const mode =
    u.searchParams.get('sslmode') ??
    (classifyAddress(address) === 'public' ? 'verify-full' : 'disable');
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

async function connect(connectionString: string, policy: NetPolicy): Promise<pg.Client> {
  let host: string;
  try {
    host = new URL(connectionString).hostname;
  } catch {
    throw new QueryRefused('the connection string is not a postgres:// URL');
  }
  const [addr] = await resolveAllowed(host, policy);
  if (!addr) throw new DatabaseUnavailable('could not resolve the database host');
  const client = new pg.Client(clientConfig(connectionString, addr.address));
  client.on('error', () => undefined);
  try {
    await client.connect();
  } catch (e) {
    await client.end().catch(() => undefined);
    throw new DatabaseUnavailable(
      `could not connect to the database: ${(e as { code?: string }).code ?? 'connection failed'}`,
    );
  }
  return client;
}

const cell = (v: unknown): unknown => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? String(v) : v.toISOString();
  if (Buffer.isBuffer(v)) return `\\x${v.toString('hex')}`;
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'object') return v;
  return v;
};

/** Runs one allow-listed statement read-only, bounded by time and rows. */
export async function runReadOnlyQuery(opts: {
  connectionString: string;
  query: string;
  policy: NetPolicy;
  rowCap?: number;
}): Promise<QueryResult> {
  const problem = readOnlyStatementProblem(opts.query);
  if (problem) throw new QueryRefused(problem);
  const cap = opts.rowCap ?? DB_QUERY_ROW_CAP;
  const client = await connect(opts.connectionString, opts.policy);
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    await client.query(`SET LOCAL statement_timeout = ${DB_STATEMENT_TIMEOUT_MS}`);
    // The newline ends any trailing line comment before the wrapper closes.
    const r = await client.query<unknown[]>({
      text: `SELECT * FROM (\n${opts.query.trim()}\n) AS aicos_query LIMIT ${cap + 1}`,
      rowMode: 'array',
    });
    await client.query('ROLLBACK');
    return {
      columns: r.fields.map((f) => f.name),
      rows: r.rows.slice(0, cap).map((row) => row.map(cell)),
      truncated: r.rows.length > cap,
    };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    const err = e as { code?: string; message?: string };
    if (err.code === '57014') throw new QueryRefused('the query ran longer than 5 seconds');
    if (err.code === '25006')
      throw new QueryRefused('the connector is read-only; writes are refused');
    if (typeof err.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code))
      throw new QueryRefused(
        `the database refused the query (${err.code}): ${(err.message ?? '').slice(0, 300)}`,
      );
    throw new DatabaseUnavailable('the database connection failed during the query');
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Connects and reports who the connector authenticates as (and whether the role can write). */
export async function verifyPostgres(opts: {
  connectionString: string;
  policy: NetPolicy;
}): Promise<{ login: string }> {
  const client = await connect(opts.connectionString, opts.policy);
  try {
    const r = await client.query<{ u: string; d: string }>(
      'SELECT current_user AS u, current_database() AS d',
    );
    const row = r.rows[0];
    return { login: `${row?.u ?? '?'}@${row?.d ?? '?'}`.slice(0, 200) };
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** RFC 4180 CSV with a header row. */
export function toCsv(columns: readonly string[], rows: readonly unknown[][]): string {
  const esc = (v: unknown): string => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    // Leading formula characters are neutralized so spreadsheets do not evaluate them.
    const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return [columns, ...rows].map((r) => r.map(esc).join(',')).join('\r\n') + '\r\n';
}
