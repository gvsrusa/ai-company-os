import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Invitation, InvitationCreated, InvitationList } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';

/**
 * ADR-0150 "Outstanding invitations": open, unexpired invitations are filtered in SQL before the
 * page limit and paged with a signed cursor; revoke rechecks eligibility under the row lock;
 * redemption is audited in its own transaction, so a redeem/revoke race has exactly one
 * effective outcome and the membership and audit trail agree. Real PostgreSQL and Keycloak.
 */
let db: TestDatabase;
let api: TestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // joins as a member
let dave: ApiClient;
let bob: ApiClient; // owner of another tenant
let tenant: string;
let bobTenant: string;
let aliceId: string;

const digest = (code: string) => `sha256:${createHash('sha256').update(code).digest('hex')}`;
const invite = async (t: string, who: ApiClient = alice, body: object = { role: 'member' }) =>
  InvitationCreated.parse((await who.post(`/v1/tenants/${t}/invitations`, body).expect(201)).body);
const listOpen = async (t: string, extra = '') =>
  InvitationList.parse(
    (await alice.get(`/v1/tenants/${t}/invitations?status=open${extra}`).expect(200)).body,
  );
const audits = async (invitationId: string) =>
  (
    await db.su.query<{ action: string; actor_id: string }>(
      `SELECT action, actor_id FROM audit_events WHERE resource_type = 'invitation' AND resource_id = $1 AND action <> 'invitation.created' ORDER BY created_at`,
      [invitationId],
    )
  ).rows;
const userId = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'outstanding-invites');
  bobTenant = await createTenant(bob, 'outstanding-invites-bob');
  aliceId = await userId(alice);
}, 120_000);
afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('outstanding invitations (ADR-0150)', () => {
  it('finds an open invitation behind 100 newer consumed ones; revoking it kills its link', async () => {
    const open = await invite(tenant, alice, { role: 'auditor', note: 'For the accountant' });
    const expired = await invite(tenant);
    await db.su.query(
      `UPDATE invitations SET expires_at = now() - interval '1 minute' WHERE id = $1`,
      [expired.id],
    );
    // 100 newer consumed invitations (half redeemed, half revoked).
    await db.su.query(
      `INSERT INTO invitations (tenant_id, role, code_sha256, note, expires_at, created_by, created_at, redeemed_by, redeemed_at, revoked_at)
       SELECT $1::uuid, 'member', 'sha256:' || encode(sha256(convert_to(g::text || $1::text, 'UTF8')), 'hex'), '', now() + interval '1 day', $2,
              now() + (g || ' seconds')::interval,
              CASE WHEN g % 2 = 0 THEN $2::uuid END, CASE WHEN g % 2 = 0 THEN now() END,
              CASE WHEN g % 2 = 1 THEN now() END
         FROM generate_series(1, 100) g`,
      [tenant, aliceId],
    );
    // The unfiltered list's first page is all consumed ones; the open one is behind them.
    const all = InvitationList.parse(
      (await alice.get(`/v1/tenants/${tenant}/invitations`).expect(200)).body,
    );
    expect(all.items).toHaveLength(100);
    expect(all.items.map((i) => i.id)).not.toContain(open.id);
    expect(all.nextCursor).not.toBeNull();
    // Filtered in SQL before the limit: only the open, unexpired one.
    const outstanding = await listOpen(tenant);
    expect(outstanding).toEqual({
      items: [
        {
          id: open.id,
          role: 'auditor',
          note: 'For the accountant',
          expiresAt: open.expiresAt,
          createdAt: open.createdAt,
          status: 'open',
        },
      ],
      nextCursor: null,
    });
    // Neither the code nor its digest is ever listed.
    for (const body of [JSON.stringify(outstanding), JSON.stringify(all)]) {
      expect(body).not.toContain(open.code);
      expect(body).not.toContain(digest(open.code));
      expect(body).not.toContain('sha256');
      expect(body).not.toContain('code');
    }
    // Revoke, then try the original link.
    const revoked = Invitation.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations/${open.id}/revoke`, {}).expect(200))
        .body,
    );
    expect(revoked.status).toBe('revoked');
    await carol.post('/v1/invitations/redeem', { code: open.code }).expect(404);
    await carol.get(`/v1/tenants/${tenant}`).expect(404);
    expect((await listOpen(tenant)).items).toEqual([]);
    expect(await audits(open.id)).toEqual([{ action: 'invitation.revoked', actor_id: aliceId }]);
  });

  it('pages open invitations by (created_at, id) with ties, and rejects foreign cursors', async () => {
    const t = await createTenant(alice, 'outstanding-paging');
    // Five open invitations with one identical creation time, plus a consumed one between.
    await db.su.query(
      `INSERT INTO invitations (tenant_id, role, code_sha256, expires_at, created_by, created_at, revoked_at)
       SELECT $1::uuid, 'member', 'sha256:' || encode(sha256(convert_to('p' || g::text || $1::text, 'UTF8')), 'hex'),
              now() + interval '1 day', $2, '2026-01-01T00:00:00Z', CASE WHEN g = 3 THEN now() END
         FROM generate_series(1, 6) g`,
      [t, aliceId],
    );
    const expected = (
      await db.su.query<{ id: string }>(
        `SELECT id FROM invitations WHERE tenant_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC, id DESC`,
        [t],
      )
    ).rows.map((r) => r.id);
    expect(expected).toHaveLength(5);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const p = await listOpen(
        t,
        `&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      seen.push(...p.items.map((i) => i.id));
      cursor = p.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(seen).toEqual(expected);
    expect(pages).toBe(3);
    const first = await listOpen(t, '&limit=2');
    // A cursor from the open list is not valid for the unfiltered list or another tenant.
    await alice
      .get(`/v1/tenants/${t}/invitations?limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`)
      .expect(400)
      .expect((r) => expect(r.body.code).toBe('invalid_cursor'));
    await alice
      .get(
        `/v1/tenants/${tenant}/invitations?status=open&cursor=${encodeURIComponent(first.nextCursor!)}`,
      )
      .expect(400);
    await alice.get(`/v1/tenants/${t}/invitations?status=all`).expect(400);
    await alice.get(`/v1/tenants/${t}/invitations?limit=101`).expect(400);
  });

  it('revoke rechecks eligibility: expired while the page was open, already used, already revoked', async () => {
    const t = await createTenant(alice, 'outstanding-recheck');
    const inv = await invite(t);
    expect((await listOpen(t)).items.map((i) => i.id)).toEqual([inv.id]);
    // It expires while the page is open.
    await db.su.query(
      `UPDATE invitations SET expires_at = now() - interval '1 second' WHERE id = $1`,
      [inv.id],
    );
    const r = await alice.post(`/v1/tenants/${t}/invitations/${inv.id}/revoke`, {}).expect(409);
    expect(r.body).toMatchObject({ code: 'invitation_not_open', status: 409 });
    expect(r.body.detail).toMatch(/expired/);
    expect((await listOpen(t)).items).toEqual([]);
    expect(await audits(inv.id)).toEqual([]);

    const used = await invite(t);
    await dave.post('/v1/invitations/redeem', { code: used.code }).expect(200);
    const u = await alice.post(`/v1/tenants/${t}/invitations/${used.id}/revoke`, {}).expect(409);
    expect(u.body.detail).toMatch(/already used/);

    const twice = await invite(t);
    await alice.post(`/v1/tenants/${t}/invitations/${twice.id}/revoke`, {}).expect(200);
    const tw = await alice.post(`/v1/tenants/${t}/invitations/${twice.id}/revoke`, {}).expect(409);
    expect(tw.body.detail).toMatch(/already revoked/);
    expect((await audits(twice.id)).map((a) => a.action)).toEqual(['invitation.revoked']);
  });

  it('a member, another tenant and a foreign invitation id get nothing', async () => {
    const t = await createTenant(alice, 'outstanding-iso');
    const inv = await invite(t);
    const forMember = await invite(t, alice, { role: 'member' });
    await carol.post('/v1/invitations/redeem', { code: forMember.code }).expect(200);
    // An ordinary member: neither the list nor revoke.
    await carol.get(`/v1/tenants/${t}/invitations?status=open`).expect(403);
    await carol.post(`/v1/tenants/${t}/invitations/${inv.id}/revoke`, {}).expect(403);
    // Another tenant's owner, at this tenant: not a member.
    await bob.get(`/v1/tenants/${t}/invitations?status=open`).expect(404);
    await bob.post(`/v1/tenants/${t}/invitations/${inv.id}/revoke`, {}).expect(404);
    // This tenant's id under Bob's own tenant: a foreign invitation id is not found.
    await bob.post(`/v1/tenants/${bobTenant}/invitations/${inv.id}/revoke`, {}).expect(404);
    const bobs = await invite(bobTenant, bob);
    await alice.post(`/v1/tenants/${t}/invitations/${bobs.id}/revoke`, {}).expect(404);
    await alice
      .post(`/v1/tenants/${t}/invitations/00000000-0000-4000-8000-000000000000/revoke`, {})
      .expect(404);
    await alice.post(`/v1/tenants/${t}/invitations/not-a-uuid/revoke`, {}).expect(400);
    // Bob's list never shows this tenant's invitation; both stayed open.
    expect(
      InvitationList.parse(
        (await bob.get(`/v1/tenants/${bobTenant}/invitations?status=open`).expect(200)).body,
      ).items.map((i) => i.id),
    ).toEqual([bobs.id]);
    expect((await listOpen(t)).items.map((i) => i.id)).toEqual([inv.id]);
  });

  it('redeem racing revoke: one effective outcome; membership and audit agree', async () => {
    const outcomes = { redeemed: 0, revoked: 0 };
    for (let i = 0; i < 6; i += 1) {
      const who = i % 2 === 0 ? dave : carol;
      const whoId = await userId(who);
      const t = await createTenant(alice, `outstanding-race-${i}`);
      const inv = await invite(t);
      const [redeem, revoke] = await Promise.all([
        who.post('/v1/invitations/redeem', { code: inv.code }),
        alice.post(`/v1/tenants/${t}/invitations/${inv.id}/revoke`, {}),
      ]);
      const redeemed = redeem.status === 200;
      const revoked = revoke.status === 200;
      // Exactly one wins; the loser sees the stable refusal.
      expect([redeemed, revoked].filter(Boolean)).toHaveLength(1);
      if (redeemed) expect(revoke.status).toBe(409);
      else expect(redeem.status).toBe(404);
      const row = (
        await db.su.query<{ redeemed_by: string | null; revoked_at: Date | null }>(
          `SELECT redeemed_by, revoked_at FROM invitations WHERE id = $1`,
          [inv.id],
        )
      ).rows[0]!;
      const member = (
        await db.su.query(`SELECT state FROM memberships WHERE tenant_id = $1 AND user_id = $2`, [
          t,
          whoId,
        ])
      ).rows;
      const trail = await audits(inv.id);
      if (redeemed) {
        outcomes.redeemed += 1;
        expect(row).toEqual({ redeemed_by: whoId, revoked_at: null });
        expect(member).toEqual([{ state: 'active' }]);
        expect(trail).toEqual([{ action: 'invitation.redeemed', actor_id: whoId }]);
      } else {
        outcomes.revoked += 1;
        expect(row.redeemed_by).toBeNull();
        expect(row.revoked_at).not.toBeNull();
        expect(member).toEqual([]);
        expect(trail).toEqual([{ action: 'invitation.revoked', actor_id: aliceId }]);
      }
    }
    expect(outcomes.redeemed + outcomes.revoked).toBe(6);
  });

  it('a suspended member who redeems stays suspended and the redemption still completes', async () => {
    const t = await createTenant(alice, 'outstanding-suspended');
    const first = await invite(t);
    await dave.post('/v1/invitations/redeem', { code: first.code }).expect(200);
    const daveId = await userId(dave);
    expect(await audits(first.id)).toEqual([{ action: 'invitation.redeemed', actor_id: daveId }]);
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE tenant_id = $1 AND user_id = $2`,
      [t, daveId],
    );
    const second = await invite(t, alice, { role: 'admin' });
    await dave.post('/v1/invitations/redeem', { code: second.code }).expect(200);
    expect(
      (
        await db.su.query(
          `SELECT role, state FROM memberships WHERE tenant_id = $1 AND user_id = $2`,
          [t, daveId],
        )
      ).rows,
    ).toEqual([{ role: 'member', state: 'suspended' }]);
    await dave.get(`/v1/tenants/${t}`).expect(404);
  });
});
