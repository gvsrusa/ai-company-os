import { MCP_TOOL_NAME } from '@aicos/domain';
import { guardedRequest, OutboundError, type NetPolicy } from './net.js';

/**
 * Minimal Model Context Protocol client over the streamable HTTP transport (INT-005): JSON-RPC 2.0
 * requests POSTed to one endpoint, answered as JSON or as a server-sent event stream. Only the
 * methods the tool gateway needs: initialize, tools/list and tools/call. Every request goes
 * through the network guard (no redirects, capped responses, timeouts).
 */
export const MCP_PROTOCOL_VERSION = '2025-06-18';
const MAX_TOOLS = 100;
const MAX_PAGES = 10;

export class McpError extends Error {
  constructor(
    message: string,
    readonly transient = false,
  ) {
    super(message);
  }
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpCallResult {
  isError: boolean;
  content: unknown[];
  structuredContent?: unknown;
}

type Json = Record<string, unknown>;

/** Extracts the JSON-RPC response with `id` from a JSON body or an SSE stream. */
export function parseRpcResponse(contentType: string, body: string, id: number): Json {
  const candidates: unknown[] = [];
  if (contentType.includes('text/event-stream')) {
    for (const event of body.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''))
        .join('\n');
      if (!data) continue;
      try {
        candidates.push(JSON.parse(data));
      } catch {
        throw new McpError('the MCP server sent a malformed event');
      }
    }
  } else {
    try {
      candidates.push(JSON.parse(body));
    } catch {
      throw new McpError('the MCP server sent malformed JSON');
    }
  }
  const flat = candidates.flatMap((c) => (Array.isArray(c) ? c : [c]));
  const msg = flat.find(
    (m): m is Json => typeof m === 'object' && m !== null && (m as Json).id === id,
  );
  if (!msg || msg.jsonrpc !== '2.0') throw new McpError('the MCP server sent no response');
  if (msg.error && typeof msg.error === 'object') {
    const e = msg.error as { code?: unknown; message?: unknown };
    throw new McpError(
      `MCP error ${typeof e.code === 'number' ? e.code : ''}: ${typeof e.message === 'string' ? e.message.slice(0, 300) : 'unknown'}`.trim(),
    );
  }
  if (!msg.result || typeof msg.result !== 'object')
    throw new McpError('the MCP response has no result');
  return msg.result as Json;
}

export class McpClient {
  private sessionId: string | null = null;
  private nextId = 1;
  private initialized = false;

  constructor(
    private readonly endpoint: string,
    private readonly token: string | null,
    private readonly policy: NetPolicy,
    private readonly timeoutMs?: number,
  ) {}

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.initialized ? { 'mcp-protocol-version': MCP_PROTOCOL_VERSION } : {}),
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
    };
  }

  private async post(
    message: Json,
  ): Promise<{ status: number; type: string; body: string; session?: string }> {
    let res;
    try {
      res = await guardedRequest({
        url: this.endpoint,
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(message),
        policy: this.policy,
        overflow: 'error',
        ...(this.timeoutMs ? { timeoutMs: this.timeoutMs } : {}),
      });
    } catch (e) {
      if (e instanceof OutboundError) throw new McpError(e.message, e.transient);
      throw e;
    }
    if (res.status >= 300 && res.status < 400)
      throw new McpError(`the MCP server answered with a redirect (HTTP ${res.status})`);
    if (res.status === 401 || res.status === 403)
      throw new McpError(`the MCP server refused the credential (HTTP ${res.status})`);
    if (res.status >= 500 || res.status === 429)
      throw new McpError(`the MCP server is unavailable (HTTP ${res.status})`, true);
    if (res.status >= 400)
      throw new McpError(`the MCP server rejected the request (HTTP ${res.status})`);
    return {
      status: res.status,
      type: res.headers['content-type'] ?? '',
      body: res.body.toString('utf8'),
      ...(res.headers['mcp-session-id'] ? { session: res.headers['mcp-session-id'] } : {}),
    };
  }

  private async rpc(method: string, params: Json): Promise<Json> {
    const id = this.nextId;
    this.nextId += 1;
    const r = await this.post({ jsonrpc: '2.0', id, method, params });
    if (r.session && /^[\x21-\x7e]{1,200}$/.test(r.session)) this.sessionId = r.session;
    return parseRpcResponse(r.type, r.body, id);
  }

  /** initialize + notifications/initialized. Returns what the server says it is. */
  async connect(): Promise<{ serverName: string; serverVersion: string; protocolVersion: string }> {
    const result = await this.rpc('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'aicos-tool-gateway', version: '1.0.0' },
    });
    const info = (result.serverInfo ?? {}) as { name?: unknown; version?: unknown };
    const caps = (result.capabilities ?? {}) as { tools?: unknown };
    if (!caps.tools) throw new McpError('the MCP server does not offer tools');
    this.initialized = true;
    const n = await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    if (n.status !== 202 && n.status !== 200 && n.status !== 204)
      throw new McpError(`the MCP server did not accept initialization (HTTP ${n.status})`);
    return {
      serverName: typeof info.name === 'string' ? info.name.slice(0, 100) : 'unknown',
      serverVersion: typeof info.version === 'string' ? info.version.slice(0, 50) : 'unknown',
      protocolVersion:
        typeof result.protocolVersion === 'string' ? result.protocolVersion.slice(0, 20) : '',
    };
  }

  /** tools/list, following cursors; tools with names we cannot address are skipped. */
  async listTools(): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const r = await this.rpc('tools/list', cursor ? { cursor } : {});
      const list = Array.isArray(r.tools) ? r.tools : [];
      for (const t of list as Json[]) {
        if (typeof t.name !== 'string' || !MCP_TOOL_NAME.test(t.name)) continue;
        tools.push({
          name: t.name,
          description: typeof t.description === 'string' ? t.description.slice(0, 1000) : '',
          inputSchema:
            t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema)
              ? (t.inputSchema as Record<string, unknown>)
              : { type: 'object', properties: {} },
        });
        if (tools.length >= MAX_TOOLS) return tools;
      }
      cursor = typeof r.nextCursor === 'string' && r.nextCursor ? r.nextCursor : undefined;
      if (!cursor) break;
    }
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    const r = await this.rpc('tools/call', { name, arguments: args });
    return {
      isError: r.isError === true,
      content: Array.isArray(r.content) ? r.content : [],
      ...(r.structuredContent !== undefined ? { structuredContent: r.structuredContent } : {}),
    };
  }
}
