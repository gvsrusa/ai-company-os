import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_APPEARANCE, InvitationCreated, MemberList } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, tokenFor, type ApiClient, type TestUser } from '../support/api.js';
import {
  ROOT_ATTRS,
  applyAppearance,
  clearAppearance,
  preferenceKey,
  readPreference,
  savePreference,
  type StorageLike,
} from '../../apps/web/src/components/appearance.js';
import { appearanceKeyFor } from '../../apps/web/src/server/appearance-key.js';

/**
 * Cowork 24b — zoom and text sizes: who can see or change them. Real PostgreSQL and real
 * Keycloak tokens. The preference never reaches the server: there is no route and no column for
 * it, a person's storage key derives from their authenticated subject alone, and a second real
 * account in the same browser reads none of the first one's choices. The browser-level checks
 * (account switch, revoked membership, foreign tenant URL, zero mutating requests) are in
 * tests/e2e/cowork-typography.spec.ts.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let bob: ApiClient; // another tenant's owner, no membership in alice's
let dave: ApiClient; // member, suspended below
let tenant: string;

class MemoryStorage implements StorageLike {
  readonly map = new Map<string, string>();
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, v);
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
}
class FakeRoot {
  readonly attrs = new Map<string, string>();
  setAttribute(n: string, v: string) {
    this.attrs.set(n, v);
  }
  removeAttribute(n: string) {
    this.attrs.delete(n);
  }
}

/** The authenticated subject of a real Keycloak access token. */
async function subject(user: TestUser): Promise<string> {
  const payload = (await tokenFor(user)).split('.')[1]!;
  return (JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub: string }).sub;
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue: `cowork-typography-sec-${randomUUID()}` });
  alice = await api.as('alice@alpha.test');
  bob = await api.as('bob@beta.test');
  dave = await api.as('dave@alpha.test');
  tenant = await createTenant(alice, 'cowork-typography-sec');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
});

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('one browser, two real accounts', () => {
  it('keys come from the subject only and carry no identity', async () => {
    const [a, d] = await Promise.all([subject('alice@alpha.test'), subject('dave@alpha.test')]);
    const ka = appearanceKeyFor(a);
    const kd = appearanceKeyFor(d);
    expect(ka).not.toBe(kd);
    for (const key of [preferenceKey(ka), preferenceKey(kd)]) {
      expect(key).not.toContain(a);
      expect(key).not.toContain(d);
      expect(key).not.toMatch(/alpha|alice|dave|@/);
      expect(key).not.toContain(tenant);
    }
  });

  it('switching accounts clears the previous person’s zoom and sizes', async () => {
    const storage = new MemoryStorage();
    const root = new FakeRoot();
    const ka = appearanceKeyFor(await subject('alice@alpha.test'));
    const kd = appearanceKeyFor(await subject('dave@alpha.test'));
    expect(
      savePreference(storage, ka, { zoom: 150, appText: 16, chatText: 18, monoText: 14 }, 0).status,
    ).toBe('saved');
    // What the initializer does for Alice, then for Dave after an account switch.
    clearAppearance(root);
    applyAppearance(root, readPreference(storage, ka).choices);
    expect(root.attrs.get('data-appearance-zoom')).toBe('150');
    clearAppearance(root);
    const daves = readPreference(storage, kd);
    expect(daves).toEqual({ status: 'none', choices: DEFAULT_APPEARANCE, revision: 0 });
    applyAppearance(root, daves.choices);
    expect(root.attrs.size).toBe(0);
    // Alice's stored text holds only enums and counters.
    const stored = JSON.parse(storage.getItem(preferenceKey(ka))!) as Record<string, unknown>;
    expect(JSON.stringify(stored)).not.toMatch(/alice|@|http|url\(/);
    expect(ROOT_ATTRS.every((a) => !root.attrs.has(a))).toBe(true);
  });
});

describe('no server-side preference', () => {
  it.each([
    ['PUT', '/v1/me/appearance'],
    ['PATCH', '/v1/me/appearance'],
    ['POST', '/v1/me/preferences'],
    ['PUT', '/v1/me/typography'],
  ])('%s %s is not a route', async (method, path) => {
    const body = { zoom: 150, appText: 16 };
    const r =
      method === 'PUT'
        ? await alice.put(path, body)
        : method === 'PATCH'
          ? await alice.patch(path, body)
          : await alice.post(path, body);
    expect([404, 405]).toContain(r.status);
  });

  it('the tenant-scoped settings path is not an API route either', async () => {
    const r = await alice.put(`/v1/tenants/${tenant}/settings/appearance`, { zoom: 150 });
    expect([404, 405]).toContain(r.status);
  });

  it('no table or column stores appearance, zoom or text size', async () => {
    const { rows } = await db.su.query<{ name: string }>(
      `SELECT table_name || '.' || column_name AS name FROM information_schema.columns
        WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
          AND (table_name ~* 'appearance|typograph' OR column_name ~* 'appearance|typograph|zoom|text_size')`,
    );
    expect(rows).toEqual([]);
  });

  it('the person record the shell reads carries no appearance', async () => {
    const me = (await alice.get('/v1/me').expect(200)).body as Record<string, unknown>;
    expect(Object.keys(me).join(',')).not.toMatch(/appearance|zoom|text|font/i);
  });
});

describe('tenant access around the settings page', () => {
  it('a foreign tenant and a suspended member read nothing of the tenant', async () => {
    expect([403, 404]).toContain((await bob.get(`/v1/tenants/${tenant}`)).status);
    expect((await dave.get(`/v1/tenants/${tenant}`)).status).toBe(200);
    const d = (await dave.get('/v1/me').expect(200)).body as { id: string };
    const version = MemberList.parse(
      (await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
    ).items.find((m) => m.userId === d.id)!.version;
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${d.id}/suspension`,
        { reason: 'typography security test' },
        { 'If-Match': `"${version}"` },
      )
      .expect(200);
    expect([403, 404]).toContain((await dave.get(`/v1/tenants/${tenant}`)).status);
    expect([403, 404]).toContain(
      (await dave.get(`/v1/tenants/${tenant}/companies?limit=5`)).status,
    );
  });

  it('an unauthenticated caller reads nothing', async () => {
    expect((await api.anon.get(`/v1/tenants/${tenant}`)).status).toBe(401);
    expect((await api.anon.get('/v1/me')).status).toBe(401);
  });
});
