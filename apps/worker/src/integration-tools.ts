import type { Selectable, Transaction } from 'kysely';
import type { CatalogTool, WorkEnvelope } from '@aicos/agent-runtime';
import type { ConnectionsTable, DB } from '@aicos/database';
import { parseIntegrationToolId, toolModelName } from '@aicos/domain';
import {
  connectionNetPolicy,
  DatabaseUnavailable,
  HTTP_METHODS,
  McpClient,
  McpError,
  NetworkRefused,
  OutboundError,
  redact,
  scopedHttpRequest,
  scopedUrl,
  ScopeRefused,
  SecretUnavailable,
  type HttpConnectionConfig,
  type HttpMethod,
  type MasterKeyring,
} from '@aicos/integrations';
import { resolveInTx } from './vault.js';
import { ToolInputError } from './coding.js';
import { recordApprovalRequest } from './approvals.js';

/**
 * Integration tools of a run (INT-005, ADR-0036): `http:<alias>` (scoped REST) and
 * `mcp:<alias>:<tool>`. Their catalog entries come from the run's company connections, read
 * through the run-bound role. A GET, or a call of an MCP tool an admin marked read-only, runs
 * here and its result is untrusted data; any other call only records an approval request
 * (http.write / mcp.call) that a person approves and executes through the API.
 */
type Trx = Transaction<DB>;
type Conn = Selectable<ConnectionsTable>;

export interface IntegrationTool {
  id: string;
  spec: CatalogTool;
  connection: Conn;
  tool?: string;
}

const PREVIEW = 64 * 1024;

export async function integrationCatalog(
  trx: Trx,
  companyId: string,
  ids: readonly string[],
): Promise<Map<string, IntegrationTool>> {
  const wanted = ids.flatMap((id) => {
    const p = parseIntegrationToolId(id);
    return p ? [{ id, ...p }] : [];
  });
  const out = new Map<string, IntegrationTool>();
  if (!wanted.length) return out;
  const conns = await trx
    .selectFrom('connections')
    .selectAll()
    .where('company_id', '=', companyId)
    .where('alias', 'in', [...new Set(wanted.map((w) => w.alias))])
    .execute();
  for (const w of wanted) {
    const c = conns.find((x) => x.alias === w.alias && x.provider === w.kind);
    if (!c) continue;
    const name = toolModelName(w.id);
    if (w.kind === 'http') {
      const cfg = c.config as unknown as HttpConnectionConfig;
      out.set(w.id, {
        id: w.id,
        connection: c,
        // Conservative catalog risk: a write needs approval. A GET is executed as a read.
        spec: {
          name,
          risk: 'high',
          approvalAction: 'http.write',
          description: `Call the "${c.display_name}" REST API at ${cfg.baseUrl}. Allowed paths (\`*\` one segment, \`**\` the rest): ${cfg.allowedPaths.join(', ')}. GET returns the response (up to 256 KB). POST, PUT, PATCH and DELETE are NOT performed: they record an approval request that people decide and execute; give a reason.`,
          parameters: {
            type: 'object',
            properties: {
              method: { type: 'string', enum: [...HTTP_METHODS] },
              path: { type: 'string', description: 'Path below the base URL, e.g. /v1/orders/42' },
              query: {
                type: 'object',
                description: 'Query parameters (string values)',
                additionalProperties: { type: 'string' },
              },
              body: { description: 'JSON body for POST, PUT or PATCH' },
              reason: { type: 'string', description: 'Why this write is needed (writes only)' },
            },
            required: ['method', 'path'],
          },
        },
      });
    } else {
      const t = c.discovered_tools.find((x) => x.name === w.tool);
      if (!t) continue;
      const readOnly = c.read_only_tools.includes(t.name);
      out.set(w.id, {
        id: w.id,
        connection: c,
        tool: t.name,
        spec: {
          name,
          risk: readOnly ? 'read' : 'high',
          ...(readOnly ? {} : { approvalAction: 'mcp.call' }),
          description: `${t.description || t.name} (MCP tool ${t.name} on "${c.display_name}").${readOnly ? '' : ' This call is NOT performed now: it records an approval request that people decide and execute.'}`,
          parameters:
            t.inputSchema && t.inputSchema.type === 'object'
              ? t.inputSchema
              : { type: 'object', properties: {} },
        },
      });
    }
  }
  return out;
}

async function secretFor(
  trx: Trx,
  c: Conn,
  tenantId: string,
  keyring: MasterKeyring | null,
): Promise<string | null> {
  if (!c.credential_ref) return null;
  try {
    return await resolveInTx(trx, keyring, c.credential_ref, tenantId, c.company_id);
  } catch (e) {
    if (e instanceof SecretUnavailable)
      throw new ToolInputError(`the connection credential is not available: ${e.message}`);
    throw e;
  }
}

function asToolError(e: unknown, secrets: (string | null)[]): never {
  if (
    e instanceof NetworkRefused ||
    e instanceof OutboundError ||
    e instanceof McpError ||
    e instanceof ScopeRefused ||
    e instanceof DatabaseUnavailable
  )
    throw new ToolInputError(
      redact(
        e.message,
        secrets.filter((s): s is string => !!s),
      ).slice(0, 300),
    );
  throw e;
}

export async function runIntegrationTool(
  trx: Trx,
  env: WorkEnvelope,
  run: { company_id: string; agent_id: string; correlation_id: string | null },
  tool: IntegrationTool,
  args: Record<string, unknown>,
  loopbackFlag: boolean,
  /** The secret store's keyring (ADR-0047); null: vault: credentials are refused. */
  keyring: MasterKeyring | null,
): Promise<{ data: unknown; event: Record<string, unknown> }> {
  const c = tool.connection;
  if (c.status !== 'active') throw new ToolInputError(`the connection ${c.alias} is ${c.status}`);
  const policy = connectionNetPolicy(c.allow_private_network, loopbackFlag);
  if (c.provider === 'http') {
    const method = typeof args.method === 'string' ? args.method.toUpperCase() : '';
    if (!(HTTP_METHODS as readonly string[]).includes(method))
      throw new ToolInputError(`method must be one of ${HTTP_METHODS.join(', ')}`);
    const path = typeof args.path === 'string' ? args.path : '';
    let query: Record<string, string> | undefined;
    if (args.query !== undefined) {
      if (
        typeof args.query !== 'object' ||
        args.query === null ||
        Array.isArray(args.query) ||
        Object.values(args.query).some((v) => typeof v !== 'string')
      )
        throw new ToolInputError('query must be an object of string values');
      query = args.query as Record<string, string>;
    }
    const config = c.config as unknown as HttpConnectionConfig;
    const call = { method: method as HttpMethod, path, query, body: args.body };
    let url: string;
    try {
      url = scopedUrl(config, call);
    } catch (e) {
      asToolError(e, []);
    }
    if (method !== 'GET') {
      const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
      if (reason.length < 1 || reason.length > 2000)
        throw new ToolInputError('reason must be 1-2000 characters for a write');
      const target = {
        connectionId: c.id,
        alias: String(c.alias),
        method,
        path,
        ...(query ? { query } : {}),
        ...(args.body !== undefined ? { body: args.body } : {}),
        url,
      };
      const row = await recordApprovalRequest(trx, env, run, {
        action: 'http.write',
        target,
        reason,
        extra: { connectionId: c.id },
        duplicate: `an approval request for ${method} ${path} with this body is already open`,
      });
      return {
        data: {
          status: 'approval pending',
          approvalRequestId: row.id,
          request: { method, path },
          requiredApprovals: row.required_approvals,
          expiresAt: row.expires_at.toISOString(),
          note: 'Nothing was sent. People decide and execute this request; continue with your task.',
        },
        event: { approvalRequestId: row.id, targetDigest: row.digest, connectionId: c.id },
      };
    }
    const token = await secretFor(trx, c, env.tenantId, keyring);
    try {
      const r = await scopedHttpRequest({ config, call, token, policy });
      return {
        data: {
          status: r.status,
          contentType: r.contentType,
          truncated: r.truncated,
          body: r.body.slice(0, PREVIEW),
        },
        event: { connectionId: c.id, method, path, status: r.status, responseSha256: r.sha256 },
      };
    } catch (e) {
      asToolError(e, [token]);
    }
  }
  // MCP
  const toolName = tool.tool;
  if (!toolName) throw new ToolInputError('unknown MCP tool');
  if (tool.spec.risk !== 'read') {
    const target = {
      connectionId: c.id,
      alias: String(c.alias),
      tool: toolName,
      arguments: args,
    };
    const row = await recordApprovalRequest(trx, env, run, {
      action: 'mcp.call',
      target,
      reason: `The agent asked to call the MCP tool ${tool.tool} on ${c.alias} (run ${env.runId}).`,
      extra: { connectionId: c.id, tool: tool.tool },
      duplicate: `an approval request to call ${tool.tool} with these arguments is already open`,
    });
    return {
      data: {
        status: 'approval pending',
        approvalRequestId: row.id,
        tool: tool.tool,
        requiredApprovals: row.required_approvals,
        expiresAt: row.expires_at.toISOString(),
        note: 'The tool was not called. People decide and execute this call; continue with your task.',
      },
      event: { approvalRequestId: row.id, targetDigest: row.digest, connectionId: c.id },
    };
  }
  const token = await secretFor(trx, c, env.tenantId, keyring);
  try {
    const client = new McpClient(String(c.config.endpointUrl), token, policy);
    await client.connect();
    const r = await client.callTool(toolName, args);
    return {
      data: { isError: r.isError, content: r.content, structuredContent: r.structuredContent },
      event: { connectionId: c.id, tool: tool.tool, isError: r.isError },
    };
  } catch (e) {
    asToolError(e, [token]);
  }
}
