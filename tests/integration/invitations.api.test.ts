import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, InvitationList, Me } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';

let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient;
let carol: ApiClient;
let dave: ApiClient;
let tenant: string;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  tenant = await createTenant(alice, 'invite-tenant');
});
afterAll(async () => {
  await api.close();
  await db.drop();
});

describe('invitations (ORG-001)', () => {
  it('owner invites; the code is returned once and only its hash is stored', async () => {
    const inv = InvitationCreated.parse(
      (
        await alice
          .post(`/v1/tenants/${tenant}/invitations`, { role: 'member', note: 'Carol' })
          .expect(201)
      ).body,
    );
    expect(inv.code.length).toBeGreaterThanOrEqual(30);
    const stored = await db.su.query(
      `SELECT row_to_json(i)::text AS j FROM invitations i WHERE id = $1`,
      [inv.id],
    );
    expect(stored.rows[0].j).not.toContain(inv.code);
    const list = InvitationList.parse(
      (await alice.get(`/v1/tenants/${tenant}/invitations`).expect(200)).body,
    );
    expect(JSON.stringify(list)).not.toContain(inv.code);
    expect(list.items[0]).toMatchObject({ id: inv.id, status: 'open', role: 'member' });

    // Carol is not a member yet.
    await carol.get(`/v1/tenants/${tenant}`).expect(404);
    expect(
      (await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200)).body,
    ).toEqual({ tenantId: tenant });
    const me = Me.parse((await carol.get('/v1/me').expect(200)).body);
    expect(me.memberships.find((m) => m.tenantId === tenant)).toMatchObject({
      role: 'member',
      state: 'active',
    });
    await carol.get(`/v1/tenants/${tenant}`).expect(200);

    // Single use.
    await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(404);
    expect(
      InvitationList.parse((await alice.get(`/v1/tenants/${tenant}/invitations`).expect(200)).body)
        .items[0]!.status,
    ).toBe('redeemed');
  });

  it('revoked and expired codes cannot be redeemed', async () => {
    const revoked = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
    );
    await alice.post(`/v1/tenants/${tenant}/invitations/${revoked.id}/revoke`, {}).expect(200);
    await dave.post('/v1/invitations/redeem', { code: revoked.code }).expect(404);
    const expired = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
    );
    await db.su.query(
      `UPDATE invitations SET expires_at = now() - interval '1 minute' WHERE id = $1`,
      [expired.id],
    );
    await dave.post('/v1/invitations/redeem', { code: expired.code }).expect(404);
    await dave.get(`/v1/tenants/${tenant}`).expect(404);
  });

  it('an invitation never changes an existing member’s role', async () => {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'admin' }).expect(201)).body,
    );
    await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
    const me = Me.parse((await carol.get('/v1/me').expect(200)).body);
    expect(me.memberships.find((m) => m.tenantId === tenant)?.role).toBe('member');
  });

  it('only owners and admins invite; other tenants cannot see invitations', async () => {
    await carol.post(`/v1/tenants/${tenant}/invitations`, { role: 'admin' }).expect(403);
    const bob = await api.as('bob@beta.test');
    await bob.get(`/v1/tenants/${tenant}/invitations`).expect(404);
    await bob.post(`/v1/tenants/${tenant}/invitations`, { role: 'admin' }).expect(404);
  });

  it('limits redemption attempts per person (brute force)', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++)
      statuses.push(
        (await dave.post('/v1/invitations/redeem', { code: `guess-${i}-xxxxxxxxxxxxxxxxxxxxxxxx` }))
          .status,
      );
    // Earlier tests already used some of Dave's attempts in this window; what matters is that
    // guesses are refused and the limiter engages within the burst.
    const first429 = statuses.indexOf(429);
    expect(first429).toBeGreaterThan(-1);
    expect(statuses.slice(0, first429).every((s) => s === 404)).toBe(true);
    expect(statuses.slice(first429).every((s) => s === 429)).toBe(true);
  });
});
