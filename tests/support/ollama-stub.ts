import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** One request the stub received on /api/chat, as sent on the wire. */
export interface OllamaStubRequest {
  model: string;
  options: Record<string, unknown>;
  messages: { role: string; content: string }[];
  tools: unknown[];
  raw: string;
}

/** What the stub answers: an HTTP status, or an Ollama /api/chat body. */
export type OllamaStubAnswer =
  | { status: number }
  | {
      content?: string;
      toolCalls?: { name: string; arguments: Record<string, unknown> }[];
      promptTokens?: number;
      completionTokens?: number;
      doneReason?: string;
    };

export interface OllamaStub {
  url: string;
  /** Every request received, in order. */
  requests: OllamaStubRequest[];
  /** Requests for one model, in order. */
  of(model: string): OllamaStubRequest[];
  /** Forgets every request and restarts each model's call count at 0. */
  reset(): void;
  close(): Promise<void>;
}

const body = (req: IncomingMessage) =>
  new Promise<string>((res, rej) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => res(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rej);
  });

/**
 * TEST-ONLY stand-in for an Ollama server's /api/chat, so a test can inspect the exact request
 * the real OllamaAdapter sends (model, options, messages) and script its answer per model and
 * per call. It never runs in production.
 */
export async function startOllamaStub(
  answer: (model: string, call: number, req: OllamaStubRequest) => OllamaStubAnswer,
): Promise<OllamaStub> {
  const requests: OllamaStubRequest[] = [];
  const calls = new Map<string, number>();
  const server: Server = createServer((req, res) => {
    void body(req).then((raw) => {
      if (req.method !== 'POST' || req.url !== '/api/chat') {
        res.writeHead(404).end();
        return;
      }
      const parsed = JSON.parse(raw) as Omit<OllamaStubRequest, 'raw'>;
      const r: OllamaStubRequest = { ...parsed, options: parsed.options ?? {}, raw };
      requests.push(r);
      const n = calls.get(r.model) ?? 0;
      calls.set(r.model, n + 1);
      const a = answer(r.model, n, r);
      if ('status' in a) {
        res.writeHead(a.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unavailable' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: r.model,
          message: {
            role: 'assistant',
            content: a.content ?? '',
            ...(a.toolCalls?.length
              ? {
                  tool_calls: a.toolCalls.map((c) => ({
                    function: { name: c.name, arguments: c.arguments },
                  })),
                }
              : {}),
          },
          done: true,
          done_reason: a.doneReason ?? 'stop',
          prompt_eval_count: a.promptTokens ?? 100,
          eval_count: a.completionTokens ?? 20,
          total_duration: 1_000_000,
        }),
      );
    });
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    of: (model) => requests.filter((r) => r.model === model),
    reset: () => {
      requests.length = 0;
      calls.clear();
    },
    close: () =>
      new Promise<void>((res) => {
        server.closeAllConnections();
        server.close(() => res());
      }),
  };
}
