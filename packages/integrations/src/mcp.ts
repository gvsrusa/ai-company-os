import { NativeMcpClient, parseMcpResponse } from '@aicos/backend-native';
import { NetworkRefused, outboundTransport, type NetPolicy } from './net.js';

/**
 * Minimal Model Context Protocol client over the streamable HTTP transport (INT-005): JSON-RPC 2.0
 * requests POSTed to one endpoint, answered as JSON or as a server-sent event stream. Only the
 * methods the tool gateway needs: initialize, tools/list and tools/call. Every request goes
 * through the network guard (no redirects, capped responses, timeouts).
 */
export const MCP_PROTOCOL_VERSION = '2025-06-18';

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

function decode<T>(reply: ReturnType<typeof parseMcpResponse>): T {
  if (reply.failure === 'type') throw new TypeError(reply.message);
  if (reply.failure === 'network') throw new NetworkRefused(reply.message);
  if (reply.failure || reply.json === undefined)
    throw new McpError(
      reply.message ?? 'the MCP server sent no response',
      reply.failure === 'transient',
    );
  return JSON.parse(reply.json) as T;
}

export function parseRpcResponse(contentType: string, body: string, id: number): Json {
  return decode(parseMcpResponse(contentType, body, id));
}

export class McpClient {
  private readonly client: NativeMcpClient;
  constructor(endpoint: string, token: string | null, policy: NetPolicy, timeoutMs?: number) {
    this.client = new NativeMcpClient(
      endpoint,
      token,
      policy.allowLoopback,
      policy.allowPrivate,
      timeoutMs || undefined,
    );
  }

  async connect(): Promise<{ serverName: string; serverVersion: string; protocolVersion: string }> {
    return decode(await this.client.connect(outboundTransport()));
  }

  async listTools(): Promise<McpTool[]> {
    return decode(await this.client.list(outboundTransport()));
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    return decode(await this.client.call(outboundTransport(), name, JSON.stringify(args)));
  }
}
