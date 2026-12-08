import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A tiny, real MCP server (streamable HTTP, JSON-RPC 2.0) for tests: initialize, the initialized
 * notification, tools/list and tools/call, answered as JSON or as a server-sent event stream.
 * No dependency; it implements exactly the subset the tool gateway uses.
 */
export interface TestTool {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  run(
    args: Record<string, unknown>,
  ): { text: string; isError?: boolean } | Promise<{ text: string; isError?: boolean }>;
}

export interface TestMcpServer {
  url: string;
  calls: {
    method: string;
    params: unknown;
    session: string | undefined;
    auth: string | undefined;
  }[];
  close(): Promise<void>;
}

const body = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });

export async function startMcpServer(
  tools: TestTool[],
  opts: { sse?: boolean; token?: string; pageSize?: number } = {},
): Promise<TestMcpServer> {
  const calls: TestMcpServer['calls'] = [];
  const session = 'test-session-1';
  const server: Server = createServer((req, res) => {
    void (async () => {
      if (req.method !== 'POST' || req.url !== '/mcp') {
        res.writeHead(404).end();
        return;
      }
      if (opts.token && req.headers.authorization !== `Bearer ${opts.token}`) {
        res.writeHead(401).end();
        return;
      }
      const msg = JSON.parse(await body(req)) as {
        id?: number;
        method: string;
        params?: Record<string, unknown>;
      };
      calls.push({
        method: msg.method,
        params: msg.params,
        session: req.headers['mcp-session-id'] as string | undefined,
        auth: req.headers.authorization,
      });
      if (msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      let result: unknown;
      let error: { code: number; message: string } | undefined;
      if (msg.method === 'initialize') {
        result = {
          protocolVersion: '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'test-mcp', version: '0.0.1' },
        };
      } else if (msg.method === 'tools/list') {
        const size = opts.pageSize ?? tools.length;
        const start = Number(msg.params?.cursor ?? 0);
        const page = tools.slice(start, start + size);
        result = {
          tools: page.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
          })),
          ...(start + size < tools.length ? { nextCursor: String(start + size) } : {}),
        };
      } else if (msg.method === 'tools/call') {
        const t = tools.find((x) => x.name === msg.params?.name);
        if (!t) error = { code: -32602, message: `unknown tool ${String(msg.params?.name)}` };
        else {
          try {
            const out = await t.run((msg.params?.arguments ?? {}) as Record<string, unknown>);
            result = { content: [{ type: 'text', text: out.text }], isError: out.isError === true };
          } catch (e) {
            // A tool that throws answers with a JSON-RPC error carrying the thrown text.
            error = { code: -32000, message: (e as Error).message };
          }
        }
      } else error = { code: -32601, message: 'method not found' };
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        ...(error ? { error } : { result }),
      });
      const headers: Record<string, string> =
        msg.method === 'initialize' ? { 'mcp-session-id': session } : {};
      if (opts.sse) {
        res.writeHead(200, { ...headers, 'content-type': 'text/event-stream' });
        res.end(`event: message\ndata: ${payload}\n\n`);
      } else {
        res.writeHead(200, { ...headers, 'content-type': 'application/json' });
        res.end(payload);
      }
    })();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
