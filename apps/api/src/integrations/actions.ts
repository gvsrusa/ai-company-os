import { createHash } from 'node:crypto';
import type { Transaction } from 'kysely';
import { z } from 'zod';
import { DataExportTarget, HttpWriteTarget, McpCallTarget, Uuid } from '@aicos/contracts';
import {
  DB_EXPORT_MAX_BYTES,
  DEFAULT_APPROVAL_POLICY,
  DomainError,
  readOnlyStatementProblem,
  type ConnectionProvider,
} from '@aicos/domain';
import {
  McpClient,
  runReadOnlyQuery,
  scopedHttpRequest,
  scopedUrl,
  ScopeRefused,
  toCsv,
  type HttpConnectionConfig,
} from '@aicos/integrations';
import type { DB as Schema } from '@aicos/database';
import { parse } from '../common/validation.js';
import type { ApprovalActionDef, ExecutionOutcome } from '../approvals/actions.js';
import { credentialFor, netPolicyFor, outboundMessage } from './connectors.js';

/**
 * Gated integration actions (ADR-0033 registry, ADR-0036): a write through a scoped REST
 * connection, a call of an MCP tool not marked read-only, and an approved data export. The
 * requester names the effect; the approved target is the exact request; the executor re-reads
 * the live connection and performs exactly that request, once.
 */
type Trx = Transaction<Schema>;
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const sha = (s: string) => `sha256:${createHash('sha256').update(s).digest('hex')}`;
const PREVIEW = 1000;

async function liveConnection(
  trx: Trx,
  companyId: string,
  id: string,
  provider: ConnectionProvider,
) {
  const c = await trx
    .selectFrom('connections')
    .selectAll()
    .where('id', '=', id)
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  if (!c) throw notFound();
  if (c.provider !== provider)
    throw new DomainError(
      'conflict',
      `This is not a${provider === 'http' ? 'n' : ''} ${provider} connection.`,
    );
  return c;
}
const requireActive = (c: { status: string }) => {
  if (c.status !== 'active')
    throw new DomainError(
      'conflict',
      `The connection is ${c.status}; verify an active connection first.`,
    );
};

function targetError(e: unknown): never {
  if (e instanceof DomainError && Array.isArray(e.extra.errors))
    throw new DomainError('validation_failed', e.detail, {
      errors: (e.extra.errors as { path: string; message: string }[]).map((x) => ({
        path: x.path === '(body)' ? 'target' : `target.${x.path}`,
        message: x.message,
      })),
    });
  throw e;
}

// ------------------------------------------------------------------ http.write
const HttpWriteRequest = z
  .object({
    connectionId: Uuid,
    method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']),
    path: z.string().min(1).max(500),
    query: z.record(z.string(), z.string().max(500)).optional(),
    body: z.unknown().optional(),
  })
  .strict();

export const httpWrite: ApprovalActionDef = {
  defaultPolicy: DEFAULT_APPROVAL_POLICY,
  async resolve(trx, _ctx, companyId, raw) {
    let input: z.infer<typeof HttpWriteRequest>;
    try {
      input = parse(HttpWriteRequest, raw);
    } catch (e) {
      targetError(e);
    }
    const c = await liveConnection(trx, companyId, input.connectionId, 'http');
    requireActive(c);
    let url: string;
    try {
      url = scopedUrl(c.config as unknown as HttpConnectionConfig, input);
    } catch (e) {
      if (e instanceof ScopeRefused) throw new DomainError('forbidden', e.message);
      throw e;
    }
    const target: z.infer<typeof HttpWriteTarget> = {
      connectionId: c.id,
      alias: String(c.alias),
      method: input.method,
      path: input.path,
      ...(input.query ? { query: input.query } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
      url,
    };
    return target;
  },
  title(raw) {
    const t = raw as z.infer<typeof HttpWriteTarget>;
    return `${t.method} ${t.path} on ${t.alias}`;
  },
  async execute({ trx, ctx, companyId, loopbackIntegrations }, raw): Promise<ExecutionOutcome> {
    const t = HttpWriteTarget.parse(raw);
    const c = await liveConnection(trx, companyId, t.connectionId, 'http').catch(() => null);
    if (!c || c.alias !== t.alias)
      return { kind: 'failed', error: 'The approved connection no longer exists.' };
    if (c.status !== 'active')
      return { kind: 'failed', error: `The connection is ${c.status}; nothing was sent.` };
    const config = c.config as unknown as HttpConnectionConfig;
    let token: string | null = null;
    try {
      if (scopedUrl(config, t) !== t.url)
        return { kind: 'failed', error: 'The approved URL no longer matches the connection.' };
      token = credentialFor(c.credential_ref, ctx.scope.tenantId);
      const r = await scopedHttpRequest({
        config,
        call: t,
        token,
        policy: netPolicyFor(c, loopbackIntegrations),
      });
      if (r.status < 200 || r.status >= 300)
        return { kind: 'failed', error: `The service answered HTTP ${r.status}.` };
      const result = {
        status: r.status,
        responseSha256: r.sha256,
        responsePreview: r.body.slice(0, PREVIEW),
        truncated: r.truncated,
      };
      return {
        kind: 'executed',
        result,
        evidence: {
          origin: `http:${t.alias}`,
          artifactUri: t.url,
          summary: { method: t.method, path: t.path, status: r.status, responseSha256: r.sha256 },
        },
      };
    } catch (e) {
      if (e instanceof DomainError && e.code === 'conflict')
        return { kind: 'failed', error: e.detail };
      const msg = outboundMessage(e, [token]);
      if (msg !== null) return { kind: 'failed', error: msg };
      throw e;
    }
  },
};

// ------------------------------------------------------------------ mcp.call
const McpCallRequest = z
  .object({
    connectionId: Uuid,
    tool: z.string().min(1).max(64),
    arguments: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();

export const mcpCall: ApprovalActionDef = {
  defaultPolicy: DEFAULT_APPROVAL_POLICY,
  async resolve(trx, _ctx, companyId, raw) {
    let input: z.infer<typeof McpCallRequest>;
    try {
      input = parse(McpCallRequest, raw);
    } catch (e) {
      targetError(e);
    }
    const c = await liveConnection(trx, companyId, input.connectionId, 'mcp');
    requireActive(c);
    if (!c.discovered_tools.some((t) => t.name === input.tool))
      throw new DomainError(
        'conflict',
        `The MCP server did not offer ${input.tool} when it was last verified.`,
      );
    const target: z.infer<typeof McpCallTarget> = {
      connectionId: c.id,
      alias: String(c.alias),
      tool: input.tool,
      arguments: input.arguments,
    };
    return target;
  },
  title(raw) {
    const t = raw as z.infer<typeof McpCallTarget>;
    return `Call ${t.tool} on ${t.alias}`;
  },
  async execute({ trx, ctx, companyId, loopbackIntegrations }, raw): Promise<ExecutionOutcome> {
    const t = McpCallTarget.parse(raw);
    const c = await liveConnection(trx, companyId, t.connectionId, 'mcp').catch(() => null);
    if (!c || c.alias !== t.alias)
      return { kind: 'failed', error: 'The approved connection no longer exists.' };
    if (c.status !== 'active')
      return { kind: 'failed', error: `The connection is ${c.status}; nothing was called.` };
    if (!c.discovered_tools.some((x) => x.name === t.tool))
      return { kind: 'failed', error: `The MCP server no longer offers ${t.tool}.` };
    let token: string | null = null;
    try {
      token = credentialFor(c.credential_ref, ctx.scope.tenantId);
      const client = new McpClient(
        String(c.config.endpointUrl),
        token,
        netPolicyFor(c, loopbackIntegrations),
      );
      await client.connect();
      const r = await client.callTool(t.tool, t.arguments);
      const text = JSON.stringify(r.content);
      if (r.isError)
        return { kind: 'failed', error: `The tool reported an error: ${text.slice(0, 500)}` };
      const result = {
        tool: t.tool,
        resultSha256: sha(text),
        resultPreview: text.slice(0, PREVIEW),
      };
      return {
        kind: 'executed',
        result,
        evidence: { origin: `mcp:${t.alias}:${t.tool}`, artifactUri: null, summary: result },
      };
    } catch (e) {
      if (e instanceof DomainError && e.code === 'conflict')
        return { kind: 'failed', error: e.detail };
      const msg = outboundMessage(e, [token]);
      if (msg !== null) return { kind: 'failed', error: msg };
      throw e;
    }
  },
};

// ------------------------------------------------------------------ data.export
const DataExportTargetRequest = z
  .object({ connectionId: Uuid, query: z.string().trim().min(1).max(2000) })
  .strict();

export const dataExport: ApprovalActionDef = {
  defaultPolicy: DEFAULT_APPROVAL_POLICY,
  async resolve(trx, _ctx, companyId, raw) {
    let input: z.infer<typeof DataExportTargetRequest>;
    try {
      input = parse(DataExportTargetRequest, raw);
    } catch (e) {
      targetError(e);
    }
    const problem = readOnlyStatementProblem(input.query);
    if (problem)
      throw new DomainError('validation_failed', `The export query is not allowed: ${problem}.`, {
        errors: [{ path: 'target.query', message: problem }],
      });
    const c = await liveConnection(trx, companyId, input.connectionId, 'postgres');
    requireActive(c);
    const target: z.infer<typeof DataExportTarget> = {
      connectionId: c.id,
      alias: String(c.alias),
      query: input.query,
      queryDigest: sha(input.query),
    };
    return target;
  },
  title(raw) {
    const t = raw as z.infer<typeof DataExportTarget>;
    return `Export query ${t.queryDigest.slice(7, 19)} from ${t.alias} as CSV`;
  },
  async execute({ trx, ctx, companyId, loopbackIntegrations }, raw): Promise<ExecutionOutcome> {
    const t = DataExportTarget.parse(raw);
    if (sha(t.query) !== t.queryDigest)
      return { kind: 'failed', error: 'The approved query does not match its digest.' };
    const c = await liveConnection(trx, companyId, t.connectionId, 'postgres').catch(() => null);
    if (!c || c.alias !== t.alias)
      return { kind: 'failed', error: 'The approved connection no longer exists.' };
    if (c.status !== 'active')
      return { kind: 'failed', error: `The connection is ${c.status}; nothing was exported.` };
    let token: string | null = null;
    try {
      token = credentialFor(c.credential_ref, ctx.scope.tenantId);
      if (!token) return { kind: 'failed', error: 'The connection has no credential.' };
      const r = await runReadOnlyQuery({
        connectionString: token,
        query: t.query,
        policy: netPolicyFor(c, loopbackIntegrations),
        maxBytes: DB_EXPORT_MAX_BYTES,
      });
      const bytes = Buffer.from(toCsv(r.columns, r.rows), 'utf8');
      if (bytes.length > 5_242_880)
        return { kind: 'failed', error: 'The export is larger than 5 MB.' };
      const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      const artifact = await trx
        .insertInto('artifacts')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: companyId,
          kind: 'data_export',
          content_type: 'text/csv; charset=utf-8',
          sha256: digest,
          size_bytes: bytes.length,
          bytes,
          run_id: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const result = {
        artifactId: artifact.id,
        sha256: digest,
        rows: r.rows.length,
        columns: r.columns,
        truncated: r.truncated,
        queryDigest: t.queryDigest,
      };
      return {
        kind: 'executed',
        result,
        evidence: {
          origin: `postgres:${t.alias}`,
          artifactUri: `/v1/artifacts/${artifact.id}`,
          summary: {
            artifactId: artifact.id,
            sha256: digest,
            rows: r.rows.length,
            truncated: r.truncated,
          },
        },
      };
    } catch (e) {
      if (e instanceof DomainError && e.code === 'conflict')
        return { kind: 'failed', error: e.detail };
      const msg = outboundMessage(e, [token]);
      if (msg !== null) return { kind: 'failed', error: msg };
      throw e;
    }
  },
};
