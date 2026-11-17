import pg from 'pg';
import {
  DB_QUERY_MAX_BYTES,
  DB_QUERY_ROW_CAP,
  DB_STATEMENT_TIMEOUT_MS,
  INTEGRATION_TIMEOUT_MS,
  readOnlyStatementProblem,
} from '@aicos/domain';
import { classifyAddress, resolveAllowed, type NetPolicy } from './net.js';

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

async function connect(connectionString: string, policy: NetPolicy): Promise<pg.Client> {
  let host: string;
  try {
    host = new URL(connectionString).hostname;
  } catch {
    throw new QueryRefused('the connection string is not a postgres:// URL');
  }
  const [addr] = await resolveAllowed(host, policy);
  if (!addr) throw new DatabaseUnavailable('could not resolve the database host');
  const client = new pg.Client(postgresClientConfig(connectionString, addr.address));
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

/** Keeps a JSON number's source text when converting it would lose precision or form (3.0). */
function parseRow(json: string): Record<string, unknown> {
  return JSON.parse(json, (_k, v: unknown, ctx?: { source?: string }) =>
    typeof v === 'number' && ctx?.source !== undefined && String(v) !== ctx.source ? ctx.source : v,
  ) as Record<string, unknown>;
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
  const problem = readOnlyStatementProblem(opts.query);
  if (problem) throw new QueryRefused(problem);
  const cap = opts.rowCap ?? DB_QUERY_ROW_CAP;
  const maxBytes = opts.maxBytes ?? DB_QUERY_MAX_BYTES;
  const client = await connect(opts.connectionString, opts.policy);
  // The newline ends any trailing line comment before the wrapper closes.
  const inner = `SELECT * FROM (\n${opts.query.trim()}\n) AS aicos_query`;
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    await client.query(`SET LOCAL statement_timeout = ${DB_STATEMENT_TIMEOUT_MS}`);
    const shape = await client.query({ text: `${inner} LIMIT 0`, rowMode: 'array' });
    const columns = shape.fields.map((f) => f.name);
    if (new Set(columns).size !== columns.length)
      throw new QueryRefused('every result column needs a distinct name (use AS)');
    const r = await client.query<{ j: string | null }>(
      `SELECT CASE WHEN sum(octet_length(j)) OVER (ROWS UNBOUNDED PRECEDING) <= ${maxBytes} THEN j END AS j
         FROM (SELECT row_to_json(r)::text AS j FROM (${inner} LIMIT ${cap + 1}) AS r) AS sized`,
    );
    await client.query('ROLLBACK');
    if (r.rows.some((x) => x.j === null))
      throw new QueryRefused(
        `the result is larger than ${maxBytes} bytes; select fewer rows or columns`,
      );
    const rows = r.rows.slice(0, cap).map((x) => {
      const o = parseRow(x.j ?? '{}');
      return columns.map((c) => o[c] ?? null);
    });
    return { columns, rows, truncated: r.rows.length > cap };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (e instanceof QueryRefused) throw e;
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
  const client = await connect(opts.connectionString, opts.policy);
  try {
    const r = await client.query<{
      u: string;
      d: string;
      su: boolean;
      bypass: boolean;
      tables: number;
      schemas: number;
      db: boolean;
      files: string[];
    }>(`SELECT current_user AS u, current_database() AS d, r.rolsuper AS su, r.rolbypassrls AS bypass,
        (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r','p','v','m','f')
            AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_'
            AND (has_table_privilege(c.oid, 'INSERT') OR has_table_privilege(c.oid, 'UPDATE')
              OR has_table_privilege(c.oid, 'DELETE') OR has_table_privilege(c.oid, 'TRUNCATE')))::int AS tables,
        (SELECT count(*) FROM pg_namespace n
          WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_'
            AND has_schema_privilege(n.oid, 'CREATE'))::int AS schemas,
        has_database_privilege(current_database(), 'CREATE') AS db,
        ARRAY(SELECT g FROM unnest(ARRAY['pg_read_server_files','pg_write_server_files','pg_execute_server_program']) g
               WHERE pg_has_role(current_user, g, 'MEMBER')) AS files
       FROM pg_roles r WHERE r.rolname = current_user`);
    const row = r.rows[0];
    if (!row) throw new QueryRefused('the database did not report the connector role');
    if (row.su || row.bypass)
      throw new QueryRefused(
        `role ${row.u} is a ${row.su ? 'superuser' : 'BYPASSRLS role'}; use a read-only role`,
      );
    if (row.files.length)
      throw new QueryRefused(
        `role ${row.u} is a member of ${row.files.join(', ')} (server file or program access); use a read-only role`,
      );
    const writes = [
      row.tables ? `write access to ${row.tables} table(s)` : null,
      row.schemas ? `CREATE on ${row.schemas} schema(s)` : null,
      row.db ? 'CREATE on the database' : null,
    ].filter(Boolean);
    if (writes.length)
      throw new QueryRefused(
        `role ${row.u} can write (${writes.join(', ')}); use a read-only role`,
      );
    return { login: `${row.u}@${row.d}`.slice(0, 200) };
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
