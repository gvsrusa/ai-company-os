import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A controlled, real OAuth 2.1 authorization server and MCP resource server on loopback, for
 * ADR-0224 tests. It publishes RFC 9728 protected resource metadata and RFC 8414 server metadata,
 * issues single-use authorization codes bound to PKCE (S256), redirect URI, client and resource,
 * exchanges them for bearer tokens, revokes tokens (RFC 7009), and serves Streamable HTTP MCP
 * (initialize, tools/list, tools/call) only to a live access token. Behaviour switches let a test
 * deny discovery, delay the token endpoint or fail provider-side revocation.
 */
export interface OAuthMcpServer {
  base: string;
  /** The MCP endpoint (`${base}/mcp`). */
  url: string;
  issuer: string;
  /** Every request, by method and path (no bodies). */
  requests: { method: string; path: string }[];
  /** Tokens the revocation endpoint revoked, by hint. */
  revoked: { token: string; hint: string | undefined }[];
  /** What a user approving the consent screen does: returns the redirect's query parameters. */
  approve(authorizationUrl: string): { code: string; state: string; iss: string };
  /** Live access tokens issued so far. */
  accessTokens(): string[];
  set(options: Partial<Behaviour>): void;
  close(): Promise<void>;
}

export interface Behaviour {
  /** tools/list answers 403. */
  denyDiscovery: boolean;
  /** The token endpoint waits this long before answering. */
  tokenDelayMs: number;
  /** The revocation endpoint answers this status (200 when unset). */
  revokeStatus: number;
  /** Publish a revocation endpoint at all. */
  revocationEndpoint: boolean;
  /** Issue refresh tokens. */
  refreshTokens: boolean;
}

const body = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });

const b64url = (b: Buffer) => b.toString('base64url');

export async function startOAuthMcpServer(
  tools: { name: string; description: string }[] = [
    { name: 'search', description: 'Search the docs' },
  ],
): Promise<OAuthMcpServer> {
  const requests: OAuthMcpServer['requests'] = [];
  const revoked: OAuthMcpServer['revoked'] = [];
  const behaviour: Behaviour = {
    denyDiscovery: false,
    tokenDelayMs: 0,
    revokeStatus: 200,
    revocationEndpoint: true,
    refreshTokens: true,
  };
  const codes = new Map<
    string,
    { challenge: string; redirect: string; client: string; resource: string; used: boolean }
  >();
  const access = new Set<string>();
  const refresh = new Set<string>();
  let base = '';

  const server: Server = createServer((req, res) => {
    void (async () => {
      const u = new URL(req.url ?? '/', base);
      requests.push({ method: req.method ?? '', path: u.pathname });
      const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'GET' && u.pathname === '/.well-known/oauth-protected-resource/mcp') {
        return send(200, { resource: `${base}/mcp`, authorization_servers: [base] });
      }
      if (req.method === 'GET' && u.pathname === '/.well-known/oauth-authorization-server') {
        return send(200, {
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          ...(behaviour.revocationEndpoint ? { revocation_endpoint: `${base}/revoke` } : {}),
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
          authorization_response_iss_parameter_supported: true,
        });
      }
      if (req.method === 'POST' && u.pathname === '/token') {
        const f = new URLSearchParams(await body(req));
        if (behaviour.tokenDelayMs > 0) {
          await new Promise((r) => setTimeout(r, behaviour.tokenDelayMs));
        }
        const c = codes.get(f.get('code') ?? '');
        const verifier = f.get('code_verifier') ?? '';
        const ok =
          f.get('grant_type') === 'authorization_code' &&
          c !== undefined &&
          !c.used &&
          c.redirect === f.get('redirect_uri') &&
          c.client === f.get('client_id') &&
          c.resource === f.get('resource') &&
          b64url(createHash('sha256').update(verifier).digest()) === c.challenge;
        if (!ok) return send(400, { error: 'invalid_grant' });
        c.used = true;
        const at = `at-${randomBytes(16).toString('hex')}`;
        access.add(at);
        const rt = behaviour.refreshTokens ? `rt-${randomBytes(16).toString('hex')}` : undefined;
        if (rt) refresh.add(rt);
        return send(200, {
          access_token: at,
          token_type: 'Bearer',
          expires_in: 3600,
          ...(rt ? { refresh_token: rt } : {}),
          scope: 'tools.read',
        });
      }
      if (req.method === 'POST' && u.pathname === '/revoke') {
        const f = new URLSearchParams(await body(req));
        if (behaviour.revokeStatus !== 200) {
          return send(behaviour.revokeStatus, { error: 'temporarily_unavailable' });
        }
        const token = f.get('token') ?? '';
        revoked.push({ token, hint: f.get('token_type_hint') ?? undefined });
        access.clear(); // revoking the grant ends every token of it
        refresh.delete(token);
        res.writeHead(200).end();
        return;
      }
      if (req.method === 'POST' && u.pathname === '/mcp') {
        const auth = req.headers.authorization ?? '';
        if (!auth.startsWith('Bearer ') || !access.has(auth.slice(7))) {
          res.writeHead(401, {
            'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
          });
          res.end();
          return;
        }
        const msg = JSON.parse(await body(req)) as {
          id?: number;
          method: string;
          params?: Record<string, unknown>;
        };
        if (msg.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        if (msg.method === 'tools/list' && behaviour.denyDiscovery) {
          res.writeHead(403).end();
          return;
        }
        const result =
          msg.method === 'initialize'
            ? {
                protocolVersion: '2025-06-18',
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: 'oauth-mcp', version: '1.0.0' },
              }
            : msg.method === 'tools/list'
              ? {
                  tools: tools.map((t) => ({
                    ...t,
                    inputSchema: { type: 'object', properties: {} },
                  })),
                }
              : { content: [{ type: 'text', text: 'ok' }], isError: false };
        return send(
          200,
          { jsonrpc: '2.0', id: msg.id, result },
          msg.method === 'initialize' ? { 'mcp-session-id': 's-1' } : {},
        );
      }
      res.writeHead(404).end();
    })();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    url: `${base}/mcp`,
    issuer: base,
    requests,
    revoked,
    approve(authorizationUrl) {
      const u = new URL(authorizationUrl);
      const p = u.searchParams;
      if (
        u.origin + u.pathname !== `${base}/authorize` ||
        p.get('response_type') !== 'code' ||
        p.get('code_challenge_method') !== 'S256' ||
        !p.get('code_challenge') ||
        !p.get('state')
      ) {
        throw new Error(`unexpected authorization request ${authorizationUrl}`);
      }
      const code = `code-${randomBytes(12).toString('hex')}`;
      codes.set(code, {
        challenge: p.get('code_challenge')!,
        redirect: p.get('redirect_uri')!,
        client: p.get('client_id')!,
        resource: p.get('resource')!,
        used: false,
      });
      return { code, state: p.get('state')!, iss: base };
    },
    accessTokens: () => [...access],
    set(options) {
      Object.assign(behaviour, options);
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
