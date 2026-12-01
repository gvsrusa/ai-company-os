import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, InvitationList, MemberList } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';

/**
 * ADR-0154: a suspended member who opens a valid invitation gets the same unavailable answer as
 * an invalid code; the decision is made inside the redemption transaction before the code is
 * consumed, so the invitation stays open for an eligible person, the suspended membership is
 * unchanged and nothing claims a join. Races against suspension and revocation have one winner,
 * and membership, invitation and audit agree with it. Real PostgreSQL and Keycloak.
 * (Redemption is rate limited per person, so this file keeps each person's attempts few.)
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient;
let dave: ApiClient;
let aliceId: string;
let carolId: string;
let daveId: string;

const invite = async (t: string, body: object = { role: 'member' }) =>
  InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${t}/invitations`, body).expect(201)).body,
  );
const openIds = async (t: string) =>
  InvitationList.parse(
    (await alice.get(`/v1/tenants/${t}/invitations?status=open`).expect(200)).body,
  ).items.map((i) => i.id);
const audits = async (invitationId: string) =>
  (
    await db.su.query<{ action: string; actor_id: string }>(
      `SELECT action, actor_id FROM audit_events WHERE resource_type = 'invitation' AND resource_id = $1 AND action <> 'invitation.created' ORDER BY created_at`,
      [invitationId],
    )
  ).rows;
const redeemedEvents = async (invitationId: string) =>
  (
    await db.su.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM outbox_events WHERE event_type = 'InvitationRedeemed' AND payload->>'invitationId' = $1`,
      [invitationId],
    )
  ).rows[0]!.n;
const membership = async (t: string, userId: string) =>
  (
    await db.su.query<{ role: string; state: string; version: number }>(
      `SELECT role, state, version FROM memberships WHERE tenant_id = $1 AND user_id = $2`,
      [t, userId],
    )
  ).rows;
const invitationRow = async (id: string) =>
  (
    await db.su.query<{
      redeemed_by: string | null;
      redeemed_at: Date | null;
      revoked_at: Date | null;
    }>(`SELECT redeemed_by, redeemed_at, revoked_at FROM invitations WHERE id = $1`, [id])
  ).rows[0]!;
const memberVersion = async (t: string, userId: string) =>
  MemberList.parse((await alice.get(`/v1/tenants/${t}/members`).expect(200)).body).items.find(
    (m) => m.userId === userId,
  )!.version;
const suspend = async (t: string, userId: string, version: number) =>
  alice.post(
    `/v1/tenants/${t}/members/${userId}/suspension`,
    { reason: 'Away for a while' },
    { 'If-Match': `"${version}"` },
  );

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
  aliceId = await me(alice);
  carolId = await me(carol);
  daveId = await me(dave);
}, 120_000);
afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('suspended member redemption (ADR-0154)', () => {
  it('is refused like an invalid code; the invitation stays open and a new teammate uses it once', async () => {
    const t = await createTenant(alice, 'suspended-redeem');
    const first = await invite(t);
    await dave.post('/v1/invitations/redeem', { code: first.code }).expect(200);
    expect(await suspend(t, daveId, await memberVersion(t, daveId)).then((r) => r.status)).toBe(
      200,
    );
    const before = await membership(t, daveId);
    expect(before).toMatchObject([{ role: 'member', state: 'suspended' }]);

    const second = await invite(t, { role: 'admin' });
    const refused = await dave.post('/v1/invitations/redeem', { code: second.code }).expect(404);
    // The same problem an unknown code gets: nothing tells the caller why.
    const unknown = await alice
      .post('/v1/invitations/redeem', { code: 'x'.repeat(43) })
      .expect(404);
    expect({ code: refused.body.code, detail: refused.body.detail }).toEqual({
      code: unknown.body.code,
      detail: unknown.body.detail,
    });
    // Membership untouched (role, state and version), code not consumed, no join claimed.
    expect(await membership(t, daveId)).toEqual(before);
    expect(await invitationRow(second.id)).toEqual({
      redeemed_by: null,
      redeemed_at: null,
      revoked_at: null,
    });
    expect(await openIds(t)).toEqual([second.id]);
    expect(await audits(second.id)).toEqual([]);
    expect(await redeemedEvents(second.id)).toBe(0);
    await dave.get(`/v1/tenants/${t}`).expect(404);

    // The intended teammate still joins with that link, exactly once.
    await carol.post('/v1/invitations/redeem', { code: second.code }).expect(200);
    expect(await membership(t, carolId)).toMatchObject([{ role: 'admin', state: 'active' }]);
    expect(await audits(second.id)).toEqual([{ action: 'invitation.redeemed', actor_id: carolId }]);
    expect(await redeemedEvents(second.id)).toBe(1);
    expect((await invitationRow(second.id)).redeemed_by).toBe(carolId);
    await carol.post('/v1/invitations/redeem', { code: second.code }).expect(404);
    expect(await openIds(t)).toEqual([]);
    expect(await membership(t, daveId)).toEqual(before);
  });

  it('an active member who redeems keeps their role and consumes the code', async () => {
    const t = await createTenant(alice, 'active-redeem');
    const first = await invite(t, { role: 'auditor' });
    await carol.post('/v1/invitations/redeem', { code: first.code }).expect(200);
    const second = await invite(t, { role: 'admin' });
    await carol.post('/v1/invitations/redeem', { code: second.code }).expect(200);
    expect(await membership(t, carolId)).toMatchObject([{ role: 'auditor', state: 'active' }]);
    expect(await audits(second.id)).toEqual([{ action: 'invitation.redeemed', actor_id: carolId }]);
  });

  it('redeem racing suspension and revocation: one winner; membership, invitation and audit agree', async () => {
    let redeemedWins = 0;
    for (let i = 0; i < 4; i += 1) {
      const [who, whoId] = i % 2 === 0 ? [dave, daveId] : [carol, carolId];
      const t = await createTenant(alice, `suspend-race-${i}`);
      const join = await invite(t);
      await who.post('/v1/invitations/redeem', { code: join.code }).expect(200);
      const version = await memberVersion(t, whoId);
      const inv = await invite(t, { role: 'admin' });
      const [redeem, suspended, revoke] = await Promise.all([
        who.post('/v1/invitations/redeem', { code: inv.code }),
        suspend(t, whoId, version),
        alice.post(`/v1/tenants/${t}/invitations/${inv.id}/revoke`, {}),
      ]);
      // The suspension does not depend on the invitation; it always lands, once.
      expect(suspended.status).toBe(200);
      const m = await membership(t, whoId);
      expect(m).toEqual([{ role: 'member', state: 'suspended', version: version + 1 }]);
      const row = await invitationRow(inv.id);
      if (redeem.status === 200) {
        redeemedWins += 1;
        // Redeemed while still active (before the suspension and the revocation).
        expect(revoke.status).toBe(409);
        expect(row).toMatchObject({ redeemed_by: whoId, revoked_at: null });
        expect(await audits(inv.id)).toEqual([{ action: 'invitation.redeemed', actor_id: whoId }]);
        expect(await redeemedEvents(inv.id)).toBe(1);
      } else {
        expect(redeem.status).toBe(404);
        expect(revoke.status).toBe(200);
        expect(row.redeemed_by).toBeNull();
        expect(row.redeemed_at).toBeNull();
        expect(row.revoked_at).not.toBeNull();
        expect(await audits(inv.id)).toEqual([{ action: 'invitation.revoked', actor_id: aliceId }]);
        expect(await redeemedEvents(inv.id)).toBe(0);
      }
    }
    expect(redeemedWins).toBeGreaterThanOrEqual(0);
  });

  it('suspension committed while the redemption waits: the redemption is refused and nothing is consumed', async () => {
    const t = await createTenant(alice, 'suspend-wait');
    const join = await invite(t);
    await dave.post('/v1/invitations/redeem', { code: join.code }).expect(200);
    const version = await memberVersion(t, daveId);
    const inv = await invite(t);
    // Hold the membership row as a suspension in progress would, then let it commit.
    const held = new pg.Client({ connectionString: db.superUrl });
    await held.connect();
    try {
      await held.query('BEGIN');
      await held.query(
        `SELECT 1 FROM memberships WHERE tenant_id = $1 AND user_id = $2 FOR UPDATE`,
        [t, daveId],
      );
      const pending = dave.post('/v1/invitations/redeem', { code: inv.code }).then((r) => r);
      // The redemption reaches the membership lock and waits behind it.
      let waited = false;
      for (let n = 0; n < 50; n += 1) {
        const w = await db.su.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%redeem_invitation%'`,
        );
        if (w.rows[0]!.n > 0) {
          waited = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      await held.query(
        `UPDATE memberships SET state = 'suspended', version = version + 1 WHERE tenant_id = $1 AND user_id = $2`,
        [t, daveId],
      );
      expect(waited).toBe(true);
      await held.query('COMMIT');
      const r = await pending;
      expect(r.status).toBe(404);
    } finally {
      await held.query('ROLLBACK').catch(() => undefined);
      await held.end();
    }
    expect(await membership(t, daveId)).toEqual([
      { role: 'member', state: 'suspended', version: version + 1 },
    ]);
    expect(await invitationRow(inv.id)).toMatchObject({ redeemed_by: null, revoked_at: null });
    expect(await openIds(t)).toEqual([inv.id]);
    expect(await audits(inv.id)).toEqual([]);
    expect(await redeemedEvents(inv.id)).toBe(0);
  });
});
