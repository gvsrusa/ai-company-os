import request from 'supertest';
import type { Server } from 'node:http';
import { OIDC } from './env.js';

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

/** Creates a tenant through the API as `user` and returns its id. */
export async function createTenant(api: ApiClient, slug: string): Promise<string> {
  const r = await api.post('/v1/tenants', { slug, name: `Tenant ${slug}` });
  if (r.status !== 201)
    throw new Error(`tenant create failed ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
