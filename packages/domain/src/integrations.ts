/**
 * Integration Hub vocabulary (PRD INT-001, INT-005, INT-007, INT-012; ADR-0036).
 *
 * Pure rules shared by the API, the worker and the web app: provider kinds, connection aliases,
 * agent tool ids for integrations, allowed-path globs, the read-only SQL allow-list and the
 * deployment flag for loopback/private integration targets.
 */
export const CONNECTION_PROVIDERS = ['github', 'http', 'mcp', 'postgres'] as const;
export type ConnectionProvider = (typeof CONNECTION_PROVIDERS)[number];

export const CONNECTION_STATUSES = ['pending', 'active', 'failed', 'revoked'] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

/** A connection alias names it inside tool ids: lowercase, digits and dashes. */
export const CONNECTION_ALIAS = /^[a-z][a-z0-9-]{1,30}$/;
/** MCP tool names as servers publish them (bounded, no separators we use ourselves). */
export const MCP_TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/** Event types a subscription may name: PascalCase event names as written to the outbox. */
export const EVENT_TYPE_NAME = /^[A-Z][A-Za-z0-9]{2,63}$/;
export const EVENT_DELIVERY_MAX_ATTEMPTS = 8;
/** Response and request bounds for every outbound integration call. */
export const INTEGRATION_RESPONSE_CAP_BYTES = 256 * 1024;
export const INTEGRATION_TIMEOUT_MS = 10_000;
/** Read-only database connector bounds (INT-007). */
export const DB_QUERY_ROW_CAP = 1000;
export const DB_STATEMENT_TIMEOUT_MS = 5000;
export const DB_QUERY_MAX_LENGTH = 2000;
/** Result size bounds (JSON bytes of the rows): a query answer, and an approved CSV export. */
export const DB_QUERY_MAX_BYTES = 1024 * 1024;
export const DB_EXPORT_MAX_BYTES = 5 * 1024 * 1024;

export type IntegrationToolId =
  { kind: 'http'; alias: string } | { kind: 'mcp'; alias: string; tool: string };

/**
 * Agent tool ids for integrations: `http:<alias>` (the scoped REST tool of one connection) and
 * `mcp:<alias>:<tool>` (one discovered tool of an MCP connection). Returns null for anything
 * else, including built-in tool names.
 */
export function parseIntegrationToolId(id: string): IntegrationToolId | null {
  const [kind, alias, tool, ...rest] = id.split(':');
  if (rest.length || alias === undefined || !CONNECTION_ALIAS.test(alias)) return null;
  if (kind === 'http' && tool === undefined) return { kind: 'http', alias };
  if (kind === 'mcp' && tool !== undefined && MCP_TOOL_NAME.test(tool))
    return { kind: 'mcp', alias, tool };
  return null;
}

/**
 * Model-facing function names may only use `[A-Za-z0-9_-]` (OpenAI-compatible APIs reject
 * colons), so `mcp:docs:search` is offered to the model as `mcp__docs__search`. Aliases never
 * contain underscores, so the first `__` after the kind always ends the alias.
 */
export function toolModelName(id: string): string {
  const p = parseIntegrationToolId(id);
  if (!p) return id;
  const name = p.kind === 'http' ? `http__${p.alias}` : `mcp__${p.alias}__${p.tool}`;
  return name.replace(/\./g, '-dot-').slice(0, 64);
}

/** Inverse of toolModelName against the run's granted ids (never trusts the model's spelling). */
export function toolIdFromModelName(name: string, granted: readonly string[]): string {
  if (granted.includes(name)) return name;
  return granted.find((id) => parseIntegrationToolId(id) && toolModelName(id) === name) ?? name;
}

/**
 * Allowed-path globs of a scoped REST connection: absolute paths where `*` matches one path
 * segment and a trailing `**` matches the rest (zero or more segments). No query strings.
 */
export const PATH_GLOB = /^\/[A-Za-z0-9._~!$&'()+,=:@%/*-]{0,199}$/;

/**
 * Characters a request path may contain: RFC 3986 path characters except `;`. Excludes `\`
 * (WHATWG URL parsing treats it as `/`), whitespace and control characters (stripped by URL
 * parsing), so the checked path is the path the URL parser produces; and `;`, because Servlet
 * containers (Tomcat, Jetty, Spring) strip `;params` from segments, turning `..;` into `..`.
 */
const PATH_CHARS = /^\/[A-Za-z0-9._~!$&'()+,=:@%/-]*$/;
/** `%` only as a well-formed `%XX` escape (no `%u`, no truncated escapes). */
const BAD_ESCAPE = /%(?![0-9A-Fa-f]{2})/;
/**
 * Percent-encodings that are refused: separators and dots (`%2e %2f %5c %3b`), percent itself,
 * control characters, and every byte ≥ 0x80 (overlong UTF-8 such as `%c0%ae`, fullwidth dots
 * such as `%ef%bc%8e`).
 */
const ENCODED_UNSAFE = /%(2e|2f|5c|3b|25|[01][0-9a-f]|7f|[89a-f][0-9a-f])/i;

export function pathAllowed(path: string, globs: readonly string[]): boolean {
  if (
    path.length > 500 ||
    !PATH_CHARS.test(path) ||
    BAD_ESCAPE.test(path) ||
    ENCODED_UNSAFE.test(path)
  )
    return false;
  const segs = path.split('/').slice(1);
  // Dot segments would let a request escape its allowed prefix after normalization.
  if (segs.some((s) => s === '.' || s === '..' || /%2e/i.test(s) || /%2f/i.test(s))) return false;
  // An empty segment other than a trailing slash (`//`) is collapsed by many servers and proxies,
  // so `/v1/items//admin` could reach another resource than the one checked.
  if (segs.some((s, i) => s === '' && i < segs.length - 1)) return false;
  return globs.some((g) => {
    const gs = g.split('/').slice(1);
    for (let i = 0; i < gs.length; i += 1) {
      if (gs[i] === '**' && i === gs.length - 1) return segs.length >= i;
      if (i >= segs.length) return false;
      if (gs[i] !== '*' && gs[i] !== segs[i]) return false;
      if (gs[i] === '*' && segs[i] === '') return false;
    }
    return segs.length === gs.length;
  });
}

/** A refused HTTP method as it may be echoed in errors: letters only, at most 10 chars. */
export const methodForMessage = (method: unknown): string =>
  String(method)
    .replace(/[^A-Za-z]/g, '?')
    .slice(0, 10);

/** A refused path as it may be echoed in errors: control characters replaced, at most 200 chars. */
export const pathForMessage = (path: string): string =>
  // eslint-disable-next-line no-control-regex
  path.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?').slice(0, 200);

/**
 * Conservative statement allow-list for the read-only connector: one statement whose first
 * keyword is SELECT or WITH, no semicolons. This is a usability guard; the READ ONLY
 * transaction and a read-only database role are the real protection.
 */
export function readOnlyStatementProblem(sql: string): string | null {
  const s = sql.trim();
  if (s.length === 0) return 'the query is empty';
  if (s.length > DB_QUERY_MAX_LENGTH)
    return `the query is longer than ${DB_QUERY_MAX_LENGTH} characters`;
  if (s.includes(';')) return 'only a single statement without semicolons is allowed';
  const first = /^[A-Za-z]+/.exec(s)?.[0]?.toUpperCase();
  if (first !== 'SELECT' && first !== 'WITH')
    return 'only statements starting with SELECT or WITH are allowed';
  return null;
}

/**
 * Deployment flag ALLOW_LOOPBACK_INTEGRATION_TARGETS (ADR-0036, after ADR-0034/0035): event
 * subscription targets and connections may reach loopback (and, for connections an owner marked
 * allowPrivateNetwork, private) addresses only when it is on. Default on only where NODE_ENV is
 * exactly `development` or `test`; unset counts as production.
 */
export function allowLoopbackIntegrationTargets(env: Record<string, string | undefined>): boolean {
  const v = env.ALLOW_LOOPBACK_INTEGRATION_TARGETS;
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v !== undefined && v !== '')
    throw new Error('ALLOW_LOOPBACK_INTEGRATION_TARGETS must be "true" or "false"');
  return env.NODE_ENV === 'development' || env.NODE_ENV === 'test';
}

/**
 * ALLOW_LOCAL_GIT_REPOSITORIES (ADR-0037): whether tenants may register `file://` repositories
 * served by the local git adapter (always confined to LOCAL_GIT_ROOT). Default on only where
 * NODE_ENV is exactly `development` or `test`; unset counts as production.
 */
export function allowLocalGitRepositories(env: Record<string, string | undefined>): boolean {
  const v = env.ALLOW_LOCAL_GIT_REPOSITORIES;
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v !== undefined && v !== '')
    throw new Error('ALLOW_LOCAL_GIT_REPOSITORIES must be "true" or "false"');
  return env.NODE_ENV === 'development' || env.NODE_ENV === 'test';
}

/** Delay before delivery attempt `n + 1` after `n` failed attempts (exponential, capped). */
export function deliveryBackoffMs(
  failedAttempts: number,
  baseMs = 5000,
  capMs = 3_600_000,
): number {
  return Math.min(capMs, baseMs * 2 ** Math.max(0, failedAttempts - 1));
}
