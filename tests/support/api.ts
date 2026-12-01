import request from 'supertest';
import type { Server } from 'node:http';
import type { Logger } from 'pino';
import type { AppDeps, createApp } from '../reference-api/src/app.js';
import type { GitHubClientFactory } from '../reference-api/src/engineering/engineering.service.js';
import { OIDC, TEST_ENVELOPE_KEY } from './env.js';
import type { TestDatabase } from './db.js';

export type TestUser =
  'alice@alpha.test' | 'bob@beta.test' | 'carol@alpha.test' | 'dave@alpha.test';

const tokenCache = new Map<TestUser, { token: string; exp: number }>();

/** Real access token from the local Keycloak test client (direct grant, TEST-ONLY client). */
export async function tokenFor(user: TestUser): Promise<string> {
  const cached = tokenCache.get(user);
  if (cached && cached.exp > Date.now() + 30_000) return cached.token;
  const pending = grants.get(user);
  if (pending) return pending;
  const grant = requestToken(user).finally(() => grants.delete(user));
  grants.set(user, grant);
  return grant;
}

const grants = new Map<TestUser, Promise<string>>();
async function requestToken(user: TestUser): Promise<string> {
  const res = await fetch(OIDC.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: OIDC.testClientId,
      username: user,
      password: OIDC.password,
      scope: 'openid',
    }),
  });
  if (!res.ok) throw new Error(`token request for ${user} failed: ${res.status}`);
  const json = (await res.json()) as { access_token: string; expires_in: number };
  tokenCache.set(user, { token: json.access_token, exp: Date.now() + json.expires_in * 1000 });
  return json.access_token;
}

export interface TestApi {
  nativeEnv: Record<string, string>;
  app: Awaited<ReturnType<typeof createApp>>;
  server: Server;
  /** The dependencies the app was built with (database pool, request metrics). */
  deps: AppDeps;
  as(user: TestUser): Promise<ApiClient>;
  anon: ApiClient;
  close(): Promise<void>;
}

export interface ApiClient {
  at(server: Server | string): ApiClient;
  get(path: string, headers?: Record<string, string>): request.Test;
  post(path: string, body?: unknown, headers?: Record<string, string>): request.Test;
  patch(path: string, body?: unknown, headers?: Record<string, string>): request.Test;
  put(path: string, body?: unknown, headers?: Record<string, string>): request.Test;
  delete(path: string, headers?: Record<string, string>): request.Test;
}

export function client(server: Server | string, user?: TestUser): ApiClient {
  const auth = (r: request.Test, headers: Record<string, string> = {}) => {
    if (user) {
      const end = r.end.bind(r);
      // A test client can outlive several real Keycloak grants. Authenticate at dispatch,
      // preserving any explicit Authorization header supplied by an individual test.
      r.end = (callback) => {
        if (r.get('Authorization')) return end(callback);
        const cached = tokenCache.get(user);
        if (cached && cached.exp > Date.now() + 30_000) {
          r.set('Authorization', 'Bearer ' + cached.token);
          return end(callback);
        }
        void tokenFor(user).then(
          (token) => {
            r.set('Authorization', 'Bearer ' + token);
            end(callback);
          },
          (error: unknown) => {
            r.abort();
            if (callback) Reflect.apply(callback, r, [error]);
            else r.emit('error', error);
          },
        );
        return r;
      };
    }
    for (const [k, v] of Object.entries(headers)) r.set(k, v);
    return r;
  };
  return {
    at: (target) => client(target, user),
    get: (p, h) => auth(request(server).get(p), h),
    post: (p, b, h) => auth(request(server).post(p), h).send(b as object),
    patch: (p, b, h) => auth(request(server).patch(p), h).send(b as object),
    put: (p, b, h) => auth(request(server).put(p), h).send(b as object),
    delete: (p, h) => auth(request(server).delete(p), h),
  };
}

export { TEST_ENVELOPE_KEY } from './env.js';

export async function startApi(
  db: TestDatabase,
  opts: {
    tenantCreateLimit?: number;
    taskQueue?: string;
    /** GitHub adapter factory, e.g. the real adapter pointed at a local GitHub stand-in. */
    github?: GitHubClientFactory;
    /** Extra configuration, e.g. deployment flags under test. */
    env?: Record<string, string>;
    /** Logger to use instead of the configured one (e.g. one that captures output). */
    log?: Logger;
  } = {},
): Promise<TestApi> {
  const [{ createApp, createLogger, defaultDeps }, { loadEnv }] = await Promise.all([
    import('../reference-api/src/app.js'),
    import('../reference-api/src/config/env.js'),
  ]);
  const env = loadEnv({
    NODE_ENV: 'test',
    DATABASE_URL: db.runtimeUrl,
    DATABASE_POOL_MAX: '4',
    OIDC_ISSUER: OIDC.issuer,
    OIDC_AUDIENCE: OIDC.audience,
    OIDC_JWKS_URL: OIDC.jwksUrl,
    CURSOR_HMAC_KEY: 'test-only-cursor-key-0123456789abcdef',
    LOG_LEVEL: process.env.TEST_API_LOG ?? 'silent',
    TENANT_CREATE_LIMIT_PER_MIN: String(opts.tenantCreateLimit ?? 100),
    WORKER_ENVELOPE_KEY: TEST_ENVELOPE_KEY,
    TEMPORAL_TASK_QUEUE: opts.taskQueue ?? 'agent-runs-unused-in-test',
    ...opts.env,
  });
  const deps = {
    ...defaultDeps(env),
    log: opts.log ?? createLogger(env),
    ...(opts.github ? { github: opts.github } : {}),
  };
  const app = await createApp(deps);
  await app.init();
  const server = app.getHttpServer() as Server;
  return {
    app,
    server,
    deps,
    nativeEnv: opts.env ?? {},
    anon: client(server),
    as: async (user) => {
      await tokenFor(user);
      return client(server, user);
    },
    async close() {
      await app.close();
      await deps.db.destroy();
      await deps.temporal.connection.close();
    },
  };
}

/** Creates a tenant through the API as `user` and returns its id. */
export async function createTenant(api: ApiClient, slug: string): Promise<string> {
  const r = await api.post('/v1/tenants', { slug, name: `Tenant ${slug}` });
  if (r.status !== 201)
    throw new Error(`tenant create failed ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
