import { createHash, createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { gzipSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMcpServer, type TestMcpServer } from '../../../tests/support/mcp-server.js';
import { classifyAddress, guardedRequest, NetworkRefused, OutboundError } from './net.js';
import { ScopeRefused, scopedHttpRequest, scopedUrl } from './http.js';
import { McpClient, McpError, parseRpcResponse } from './mcp.js';
import { signEvent, verifyEventSignature } from './events.js';
import { postgresClientConfig, QueryRefused, toCsv } from './postgres-readonly.js';

const OPEN = { allowLoopback: true, allowPrivate: false };
const CLOSED = { allowLoopback: false, allowPrivate: false };

describe('address classification', () => {
  it.each([
    ['127.0.0.1', 'loopback'],
    ['127.255.0.9', 'loopback'],
    ['::1', 'loopback'],
    ['::ffff:127.0.0.1', 'loopback'],
    ['10.1.2.3', 'private'],
    ['172.20.0.1', 'private'],
    ['192.168.1.1', 'private'],
    ['169.254.169.254', 'private'],
    ['100.64.0.1', 'private'],
    ['0.0.0.0', 'private'],
    ['fe80::1', 'private'],
    ['fd00::1', 'private'],
    ['::ffff:10.0.0.1', 'private'],
    ['::', 'private'],
    ['8.8.8.8', 'public'],
    ['2606:4700:4700::1111', 'public'],
    ['not an ip', 'private'],
    ['::a00:1', 'private'],
    ['::7f00:1', 'private'],
    ['64:ff9b:1::a', 'private'],
    ['fec0::1', 'private'],
  ])('%s is %s', (ip, cls) => expect(classifyAddress(ip)).toBe(cls));
});

let server: Server;
let base: string;
const seen: { method: string; url: string; body: string; auth?: string }[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({
        method: req.method!,
        url: req.url!,
        body: Buffer.concat(chunks).toString(),
        ...(req.headers.authorization ? { auth: req.headers.authorization } : {}),
      });
      if (req.url === '/wire') {
        res
          .writeHead(200, {
            'content-encoding': 'gzip',
            'x-frame': req.headers['content-length'] ?? 'missing',
            'set-cookie': ['a=1', 'b=2'],
          })
          .end(gzipSync('raw wire body'));
      } else if (req.url === '/redirect') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest' }).end();
      } else if (req.url === '/big') {
        res.writeHead(200, { 'content-type': 'text/plain' }).end('x'.repeat(300 * 1024));
      } else if (req.url === '/slow') {
        setTimeout(() => res.writeHead(200).end('late'), 1500);
      } else {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ ok: req.url }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('guardedRequest', () => {
  it('reaches loopback only when the policy allows it', async () => {
    const ok = await guardedRequest({ url: `${base}/x`, method: 'GET', policy: OPEN });
    expect(ok.status).toBe(200);
    await expect(
      guardedRequest({ url: `${base}/x`, method: 'GET', policy: CLOSED }),
    ).rejects.toThrow(NetworkRefused);
    await expect(
      guardedRequest({
        url: base.replace('127.0.0.1', 'localhost') + '/x',
        method: 'GET',
        policy: CLOSED,
      }),
    ).rejects.toThrow(NetworkRefused);
  });

  it('refuses private and metadata addresses, credentials in URLs and other schemes', async () => {
    for (const url of [
      'http://169.254.169.254/latest',
      'https://10.0.0.1/',
      'http://[::ffff:10.0.0.1]/',
    ])
      await expect(guardedRequest({ url, method: 'GET', policy: OPEN })).rejects.toThrow(
        NetworkRefused,
      );
    await expect(
      guardedRequest({ url: `http://u:p@127.0.0.1:1/`, method: 'GET', policy: OPEN }),
    ).rejects.toThrow(NetworkRefused);
    await expect(
      guardedRequest({ url: 'file:///etc/passwd', method: 'GET', policy: OPEN }),
    ).rejects.toThrow(NetworkRefused);
  });

  it('never follows redirects', async () => {
    const r = await guardedRequest({ url: `${base}/redirect`, method: 'GET', policy: OPEN });
    expect(r.status).toBe(302);
    expect(seen.filter((s) => s.url === '/latest')).toEqual([]);
  });

  it('frames an empty POST and preserves encoded bodies and repeated headers', async () => {
    const r = await guardedRequest({ url: `${base}/wire`, method: 'POST', policy: OPEN });
    expect(r.headers).toMatchObject({
      'x-frame': '0',
      'content-encoding': 'gzip',
      'set-cookie': 'a=1, b=2',
    });
    expect(r.body).toEqual(gzipSync('raw wire body'));
  });

  it('caps responses (truncate or error) and times out', async () => {
    const t = await guardedRequest({
      url: `${base}/big`,
      method: 'GET',
      policy: OPEN,
      overflow: 'truncate',
    });
    expect(t.truncated).toBe(true);
    expect(t.body.length).toBe(256 * 1024);
    await expect(
      guardedRequest({ url: `${base}/big`, method: 'GET', policy: OPEN }),
    ).rejects.toThrow(OutboundError);
    await expect(
      guardedRequest({ url: `${base}/slow`, method: 'GET', policy: OPEN, timeoutMs: 200 }),
    ).rejects.toMatchObject({ transient: true });
  });
});

describe('resolution and plain http (one decision per connect)', () => {
  it('decides the plain-http allowance on the same resolution the socket connects with', async () => {
    let calls = 0;
    // Rebinding: loopback first, a public address afterwards. Only the first answer is used.
    const resolver = async () => {
      calls += 1;
      return calls === 1
        ? [{ address: '127.0.0.1', family: 4 }]
        : [{ address: '93.184.216.34', family: 4 }];
    };
    const port = new URL(base).port;
    const r = await guardedRequest({
      url: `http://rebind.test:${port}/x`,
      method: 'GET',
      policy: OPEN,
      resolver,
    });
    expect(r.status).toBe(200);
    expect(calls).toBe(1);
  });

  it('refuses plain http to a name that resolves to a public address, resolving once', async () => {
    let calls = 0;
    const resolver = async () => {
      calls += 1;
      return [{ address: '93.184.216.34', family: 4 }];
    };
    await expect(
      guardedRequest({ url: 'http://public.test/x', method: 'GET', policy: OPEN, resolver }),
    ).rejects.toThrow('public targets must use https');
    expect(calls).toBe(1);
  });

  it('does not disclose resolved addresses in refusals', async () => {
    const e = await guardedRequest({
      url: 'http://inside.test/x',
      method: 'GET',
      policy: CLOSED,
      resolver: async () => [{ address: '10.9.8.7', family: 4 }],
    }).catch((x: unknown) => x as Error);
    expect(e).toBeInstanceOf(NetworkRefused);
    expect((e as Error).message).not.toContain('10.9.8.7');
    expect((e as Error).message).toMatch(/private address/);
  });
});

describe('scoped REST', () => {
  const config = () => ({ baseUrl: `${base}/api`, allowedPaths: ['/v1/orders/*', '/v1/items/**'] });

  it('allows only listed paths below the base URL', () => {
    expect(scopedUrl(config(), { method: 'GET', path: '/v1/orders/7' })).toBe(
      `${base}/api/v1/orders/7`,
    );
    expect(scopedUrl(config(), { method: 'GET', path: '/v1/items/a/b', query: { q: 'x y' } })).toBe(
      `${base}/api/v1/items/a/b?q=x+y`,
    );
    for (const path of [
      '/v1/orders',
      '/v1/orders/7/lines',
      '/v1/orders/../admin',
      '/v1/orders/%2e%2e',
      '/admin',
    ])
      expect(() => scopedUrl(config(), { method: 'GET', path })).toThrow(ScopeRefused);
    expect(() => scopedUrl(config(), { method: 'TRACE' as never, path: '/v1/orders/1' })).toThrow(
      ScopeRefused,
    );
    // An empty non-trailing segment is refused.
    expect(() => scopedUrl(config(), { method: 'GET', path: '/v1/items//admin' })).toThrow(
      ScopeRefused,
    );
    // The refused method is echoed sanitized: no control characters or header injection.
    let msg = '';
    try {
      scopedUrl(config(), { method: 'G\r\nX-Evil: 1' as never, path: '/v1/orders/1' });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toBe('method G??X?Evil? is not supported');
  });

  it('refuses paths that URL parsing would rewrite (backslash, encodings, whitespace) and never sends them', async () => {
    const before = seen.length;
    for (const path of [
      '/v1/orders/x\\..\\..\\admin',
      '/v1/orders/.\t./admin',
      '/v1/orders/%5C..%5Cadmin',
      '/v1/orders/%5c',
      '/v1/orders/a\tb',
      '/v1/orders/a\nb',
      '/v1/orders/a b',
      '/v1/orders/%00',
      '/v1/orders/%252e%252e',
      '/v1/items/..;/..;/admin',
      '/v1/orders/..;',
      '/v1/orders/.;',
      '/v1/items/x/..%3b/',
      '/v1/items/%c0%ae%c0%ae/admin',
      '/v1/orders/%u002e',
    ]) {
      expect(() => scopedUrl(config(), { method: 'GET', path }), path).toThrow(ScopeRefused);
      await expect(
        scopedHttpRequest({
          config: config(),
          call: { method: 'GET', path },
          token: null,
          policy: OPEN,
        }),
      ).rejects.toThrow(ScopeRefused);
    }
    expect(seen.length).toBe(before);
  });

  it('sends the bearer credential and JSON body, and hashes the response', async () => {
    const r = await scopedHttpRequest({
      config: config(),
      call: { method: 'POST', path: '/v1/orders/9', body: { qty: 2 } },
      token: 'tok-123456',
      policy: OPEN,
    });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ ok: '/api/v1/orders/9' });
    expect(r.sha256).toBe(`sha256:${createHash('sha256').update(r.body).digest('hex')}`);
    const last = seen.at(-1)!;
    expect(last).toMatchObject({ method: 'POST', body: '{"qty":2}', auth: 'Bearer tok-123456' });
  });
});

describe('MCP client', () => {
  let mcp: TestMcpServer;
  let sse: TestMcpServer;
  const tools = [
    {
      name: 'echo',
      description: 'Echo',
      run: (a: Record<string, unknown>) => ({ text: String(a.text) }),
    },
    { name: 'fail', description: 'Always fails', run: () => ({ text: 'nope', isError: true }) },
    { name: 'bad name!', description: 'unaddressable', run: () => ({ text: '' }) },
  ];
  beforeAll(async () => {
    mcp = await startMcpServer(tools, { token: 'mcp-secret-1', pageSize: 1 });
    sse = await startMcpServer(tools, { sse: true });
  });
  afterAll(async () => {
    await mcp.close();
    await sse.close();
  });

  it('initializes, lists tools across pages and calls one (JSON responses)', async () => {
    const c = new McpClient(mcp.url, 'mcp-secret-1', OPEN);
    expect(await c.connect()).toMatchObject({
      serverName: 'test-mcp',
      protocolVersion: '2025-06-18',
    });
    expect((await c.listTools()).map((t) => t.name)).toEqual(['echo', 'fail']);
    expect(await c.callTool('echo', { text: 'hi' })).toEqual({
      isError: false,
      content: [{ type: 'text', text: 'hi' }],
    });
    expect((await c.callTool('fail', {})).isError).toBe(true);
    await expect(c.callTool('missing', {})).rejects.toThrow(McpError);
    // The session id from initialize is sent on later requests.
    expect(mcp.calls.at(-1)!.session).toBe('test-session-1');
    expect(mcp.calls.map((x) => x.method).slice(0, 2)).toEqual([
      'initialize',
      'notifications/initialized',
    ]);
  });

  it('reads event-stream responses', async () => {
    const c = new McpClient(sse.url, null, OPEN);
    await c.connect();
    expect((await c.callTool('echo', { text: 'sse' })).content).toEqual([
      { type: 'text', text: 'sse' },
    ]);
  });

  it('refuses a wrong credential and a closed network policy', async () => {
    await expect(new McpClient(mcp.url, 'wrong', OPEN).connect()).rejects.toThrow(
      /refused the credential/,
    );
    await expect(new McpClient(mcp.url, 'mcp-secret-1', CLOSED).connect()).rejects.toThrow();
  });

  it('preserves arbitrary result JSON and UTF-16 error text from the server', () => {
    const wire = '{"\\ud800":null,"jsonrpc":"2.0","id":1,"result":{"s":"\\udc00","n":1e999}}';
    expect(parseRpcResponse('application/json', wire, 1)).toEqual({ s: '\udc00', n: Infinity });
    const message = 'x' + '💐'.repeat(150);
    const error = JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 7, message } });
    expect(() => parseRpcResponse('application/json', error, 1)).toThrow(
      new McpError('MCP error 7: ' + message.slice(0, 300)),
    );
    expect(() => parseRpcResponse('text/event-stream', 'data: ' + wire + '\n\ndata: {', 1)).toThrow(
      'malformed event',
    );
  });

  it('parses JSON-RPC errors and ignores unrelated messages', () => {
    expect(() =>
      parseRpcResponse(
        'application/json',
        '{"jsonrpc":"2.0","id":1,"error":{"code":-1,"message":"x"}}',
        1,
      ),
    ).toThrow(/MCP error -1: x/);
    expect(() =>
      parseRpcResponse('application/json', '{"jsonrpc":"2.0","id":2,"result":{}}', 1),
    ).toThrow(/no response/);
  });
});

describe('event signatures', () => {
  const body = '{"id":"e1"}';
  it('interoperates with an independent signer on raw binary slices and canonical timestamps', () => {
    const raw = Uint8Array.from([64, 0, 255, 193, 0, 42]).subarray(1, 5);
    const secret = 'fixture-π';
    const sig = 'sha256=' + createHmac('sha256', secret).update('147.').update(raw).digest('hex');
    expect(signEvent(raw, 147, secret)).toBe(sig);
    expect(
      verifyEventSignature(raw, { signature: sig, timestamp: '00147' }, secret, { now: 447 }),
    ).toBe(true);
    expect(
      verifyEventSignature(raw, { signature: sig, timestamp: '00147' }, secret, { now: 448 }),
    ).toBe(false);
  });
  it('verifies at the receiver and rejects tampering, wrong secrets and stale timestamps', () => {
    const ts = 1_800_000_000;
    const sig = signEvent(body, ts, 'whsec-0123456789');
    const ok = { signature: sig, timestamp: String(ts) };
    expect(verifyEventSignature(body, ok, 'whsec-0123456789', { now: ts + 10 })).toBe(true);
    expect(verifyEventSignature(`${body} `, ok, 'whsec-0123456789', { now: ts })).toBe(false);
    expect(verifyEventSignature(body, ok, 'other-secret-xyz', { now: ts })).toBe(false);
    expect(
      verifyEventSignature(body, { ...ok, timestamp: String(ts + 1) }, 'whsec-0123456789', {
        now: ts,
      }),
    ).toBe(false);
    expect(verifyEventSignature(body, ok, 'whsec-0123456789', { now: ts + 301 })).toBe(false);
  });
});

describe('CSV', () => {
  it('preserves JavaScript string code units in quoted and unquoted cells', () => {
    expect(toCsv(['x'], [['\ud800'], ['a,\udfff']])).toBe('x\r\n\ud800\r\n"a,\udfff"\r\n');
  });
  it('quotes and neutralizes formulas', () => {
    expect(
      toCsv(
        ['a', 'b'],
        [
          ['x,y', '=1+1'],
          [null, { k: 1 }],
        ],
      ),
    ).toBe('a,b\r\n"x,y",\'=1+1\r\n,"{""k"":1}"\r\n');
  });
});

describe('refused-path messages', () => {
  it('strip control characters and stay short', () => {
    const config = { baseUrl: 'https://api.example.test', allowedPaths: ['/a/*'] };
    const e = (() => {
      try {
        scopedUrl(config, { method: 'GET', path: `/b/\u0007\u001b[2J${'x'.repeat(400)}` });
      } catch (x) {
        return x as Error;
      }
      return null;
    })();
    expect(e).toBeInstanceOf(ScopeRefused);
    expect([...(e?.message ?? '')].some((ch) => ch.charCodeAt(0) < 0x20)).toBe(false);
    expect(e?.message.length).toBeLessThan(260);
  });
});

describe('postgres connection config', () => {
  it('requires TLS except for a loopback database', () => {
    const url = (q: string) => `postgres://ro:pw@db.internal:5432/app${q}`;
    expect(postgresClientConfig(url(''), '127.0.0.1').ssl).toBe(false);
    expect(postgresClientConfig(url(''), '10.1.2.3').ssl).toMatchObject({
      rejectUnauthorized: true,
      servername: 'db.internal',
    });
    expect(postgresClientConfig(url('?sslmode=require'), '8.8.8.8').ssl).toMatchObject({
      rejectUnauthorized: true,
    });
    expect(() => postgresClientConfig(url('?sslmode=disable'), '10.1.2.3')).toThrow(QueryRefused);
    expect(() => postgresClientConfig(url('?sslmode=disable'), '8.8.8.8')).toThrow(QueryRefused);
    expect(postgresClientConfig(url('?sslmode=disable'), '127.0.0.1').ssl).toBe(false);
  });
});
