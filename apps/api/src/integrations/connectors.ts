import type { Selectable } from 'kysely';
import type { z } from 'zod';
import type { Connection } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import {
  connectionNetPolicy,
  DatabaseUnavailable,
  McpClient,
  McpError,
  NetworkRefused,
  OutboundError,
  probeHttpConnection,
  QueryRefused,
  redact,
  ScopeRefused,
  verifyPostgres,
  type HttpConnectionConfig,
  type NetPolicy,
} from '@aicos/integrations';
import type { ConnectionsTable, DiscoveredTool } from '@aicos/database';
import { credentialProblem, type SecretAt, type SecretStore } from '../secrets/secret-store.js';

type ConnRow = Selectable<ConnectionsTable>;
const iso = (d: Date) => d.toISOString();

export const toConnection = (c: ConnRow): z.infer<typeof Connection> => ({
  id: c.id,
  companyId: c.company_id,
  provider: c.provider,
  alias: c.alias,
  displayName: c.display_name,
  credentialRef: c.credential_ref,
  webhookSecretRef: c.webhook_secret_ref,
  config: c.config,
  allowPrivateNetwork: c.allow_private_network,
  status: c.status,
  accountLogin: c.account_login,
  capabilities: c.capabilities,
  tools: c.discovered_tools.map((t) => ({
    name: t.name,
    description: t.description,
    readOnly: c.read_only_tools.includes(t.name),
  })),
  lastVerifiedAt: c.last_verified_at ? iso(c.last_verified_at) : null,
  lastError: c.last_error,
  revokedAt: c.revoked_at ? iso(c.revoked_at) : null,
  version: c.version,
  createdAt: iso(c.created_at),
});

export const netPolicyFor = (c: ConnRow, loopbackFlag: boolean): NetPolicy =>
  connectionNetPolicy(c.allow_private_network, loopbackFlag);

/**
 * Resolves a connection credential (`env:` or `vault:` of the connection's company) in this
 * process; a stable, secret-free error otherwise.
 */
export async function credentialFor(
  store: SecretStore,
  c: Pick<ConnRow, 'credential_ref' | 'company_id' | 'tenant_id'>,
  at: SecretAt,
): Promise<string | null> {
  const ref = c.credential_ref;
  if (!ref) return null;
  try {
    return await store.resolve(ref, { tenantId: c.tenant_id, companyId: c.company_id, at });
  } catch (e) {
    throw credentialProblem(e, ref, c.tenant_id, 'this service');
  }
}

/** A secret-free message for an outbound failure (null: not an outbound failure). */
export function outboundMessage(e: unknown, secrets: (string | null)[]): string | null {
  if (
    e instanceof NetworkRefused ||
    e instanceof OutboundError ||
    e instanceof McpError ||
    e instanceof ScopeRefused ||
    e instanceof QueryRefused ||
    e instanceof DatabaseUnavailable
  )
    return redact(
      e.message,
      secrets.filter((s): s is string => !!s),
    ).slice(0, 500);
  return null;
}

export type VerifyUpdate = Partial<{
  status: 'active' | 'failed';
  account_login: string | null;
  capabilities: string[];
  last_verified_at: Date;
  last_error: string | null;
  discovered_tools: string;
  read_only_tools: string[];
}>;

/**
 * Verifies an http, mcp or postgres connection against the live service. Every failure,
 * including a timeout, is recorded as `failed` with its reason (never a silent success).
 */
export async function verifyIntegration(
  store: SecretStore,
  c: ConnRow,
  at: SecretAt,
  loopbackFlag: boolean,
): Promise<VerifyUpdate> {
  let token: string | null = null;
  try {
    token = await credentialFor(store, c, at);
    const policy = netPolicyFor(c, loopbackFlag);
    const ok = { status: 'active' as const, last_verified_at: new Date(), last_error: null };
    if (c.provider === 'http') {
      const r = await probeHttpConnection({
        config: c.config as unknown as HttpConnectionConfig,
        token,
        policy,
      });
      return { ...ok, account_login: r.host, capabilities: ['http.read', 'http.write'] };
    }
    if (c.provider === 'mcp') {
      const client = new McpClient(String(c.config.endpointUrl), token, policy);
      const info = await client.connect();
      const tools: DiscoveredTool[] = await client.listTools();
      const names = tools.map((t) => t.name);
      return {
        ...ok,
        account_login: `${info.serverName} ${info.serverVersion}`.slice(0, 200),
        capabilities: ['mcp.tools'],
        discovered_tools: JSON.stringify(tools),
        // A read-only mark only survives for a tool the server still offers.
        read_only_tools: c.read_only_tools.filter((t) => names.includes(t)),
      };
    }
    if (c.provider === 'postgres') {
      if (!token) throw new QueryRefused('the connection has no credential');
      const r = await verifyPostgres({ connectionString: token, policy });
      return { ...ok, account_login: r.login, capabilities: ['sql.read'] };
    }
    throw new DomainError('conflict', `Unsupported provider ${c.provider}.`);
  } catch (e) {
    if (e instanceof DomainError && e.code === 'conflict')
      return { status: 'failed', last_error: e.detail.slice(0, 500) };
    const msg = outboundMessage(e, [token]);
    if (msg !== null) return { status: 'failed', last_error: msg };
    throw e;
  }
}
