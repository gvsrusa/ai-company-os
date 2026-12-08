import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Team } from '@aicos/contracts';
import { createTenant } from '../support/api.js';
import { teamSeatWorld, type TeamSeatWorld } from '../support/team-seats.js';

/**
 * Cowork 17c security negatives (ADR-0230 addendum), through real Keycloak principals and RLS
 * under app_runtime: another tenant, no membership, a suspended steward, an auditor, a member
 * who neither edits the roster nor steers the seat, mismatched ids and stale versions.
 */
let w: TeamSeatWorld;
let team: Team;

beforeAll(async () => {
  w = await teamSeatWorld('team-seats-sec');
  team = Team.parse((await w.createTeam(w.alice, w.seatsBody()).expect(201)).body);
}, 240_000);
afterAll(async () => {
  await w?.close();
});

const seatOf = (key: string) => team.seats.find((s) => s.assignment.key === key)!;

describe('Cowork 17c team seats: access', () => {
  it('refuses unauthenticated callers', async () => {
    await w.api.anon.get(`/v1/teams/${team.id}`).set('X-Tenant-Id', w.tenant).expect(401);
    await w.api.anon
      .post(`/v1/teams/${team.id}/seats/${seatOf('api').id}/controls`, {})
      .set('X-Tenant-Id', w.tenant)
      .expect(401);
  });

  it('another tenant (and a caller with no membership there) sees and changes nothing', async () => {
    const other = await createTenant(w.bob, `ts-other-${randomUUID().slice(0, 8)}`);
    const h = { 'X-Tenant-Id': other };
    await w.bob.get(`/v1/teams/${team.id}`, h).expect(404);
    await w.bob.get(`${w.teamsUrl}?draftId=${w.draftId}`, h).expect(404);
    await w.bob
      .post(
        `/v1/teams/${team.id}/seats/${seatOf('feed').id}/controls`,
        { kind: 'pause', clientRequestId: `ctl-${randomUUID()}` },
        { ...h, 'If-Match': `"${seatOf('feed').version}"` },
      )
      .expect(404);
    // alice holds no membership in bob's tenant.
    expect([403, 404]).toContain((await w.alice.get(`/v1/teams/${team.id}`, h)).status);
    expect((await w.seat(w.alice, team.id, 'feed')).state).toBe('active');
  });

  it('an auditor reads but cannot create, edit the roster or control a seat', async () => {
    const t = await w.team(w.carol, team.id);
    expect(t.viewer.canEditRoster).toBe(false);
    expect(t.seats.every((s) => s.allowedControls.length === 0)).toBe(true);
    await w.createTeam(w.carol, w.seatsBody()).expect(403);
    await w.carol
      .patch(`/v1/teams/${team.id}`, { name: 'x' }, { ...w.h, 'If-Match': `"${t.rosterRevision}"` })
      .expect(403);
    await w.control(w.carol, seatOf('feed'), 'pause').expect(403);
  });

  it('a member who neither edits the roster nor steers the seat cannot control it or read its mail', async () => {
    // dave steers api, not feed or the leader seat.
    const r = await w.control(w.dave, seatOf('feed'), 'pause').expect(403);
    expect(r.body.code).toBe('team_seat_control_forbidden');
    const add = await w.dave
      .post(
        `/v1/teams/${team.id}/seats`,
        { assignmentKey: 'feed', agentId: w.ids.rex },
        { ...w.h, 'If-Match': `"${team.rosterRevision}"` },
      )
      .expect(403);
    expect(add.body.code).toBe('team_roster_authority_required');
    expect((await w.seat(w.dave, team.id, 'feed')).mailbox).toBeNull();
    expect((await w.seat(w.dave, team.id, 'feed')).viewer.steward).toBe(false);
  });

  it('a suspended steward controls nothing', async () => {
    const version = async () =>
      (
        await w.q<{ version: number }>(
          `SELECT version FROM memberships WHERE tenant_id = $1 AND user_id = $2`,
          [w.tenant, w.ids.dave],
        )
      )[0]!.version;
    await w.alice
      .post(
        `/v1/tenants/${w.tenant}/members/${w.ids.dave}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await version()}"` },
      )
      .expect(200);
    await w.dave.get(`/v1/teams/${team.id}`, w.h).expect(404);
    await w.control(w.dave, seatOf('api'), 'pause').expect(404);
    await w.alice
      .post(
        `/v1/tenants/${w.tenant}/members/${w.ids.dave}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${await version()}"` },
      )
      .expect(200);
    expect((await w.seat(w.alice, team.id, 'api')).state).toBe('active');
  });

  it('mismatched team and seat ids are not found', async () => {
    const api = seatOf('api');
    await w.dave
      .post(
        `/v1/teams/${randomUUID()}/seats/${api.id}/controls`,
        { kind: 'pause', clientRequestId: `ctl-${randomUUID()}` },
        { ...w.h, 'If-Match': `"${api.version}"` },
      )
      .expect(404);
    await w.control(w.dave, { ...api, id: randomUUID() }, 'pause').expect(404);
    await w.alice
      .patch(
        `/v1/teams/${team.id}/seats/${randomUUID()}`,
        { removed: true },
        { ...w.h, 'If-Match': `"${team.rosterRevision}"` },
      )
      .expect(404);
  });

  it('stale seat versions and roster revisions are refused; a missing precondition is required', async () => {
    const api = await w.seat(w.dave, team.id, 'api');
    await w.control(w.dave, api, 'pause', { version: api.version + 7 }).expect(412);
    await w.dave
      .post(
        `/v1/teams/${team.id}/seats/${api.id}/controls`,
        { kind: 'pause', clientRequestId: `ctl-${randomUUID()}` },
        w.h,
      )
      .expect(428);
    await w.alice
      .patch(
        `/v1/teams/${team.id}`,
        { name: 'Renamed' },
        { ...w.h, 'If-Match': `"${team.rosterRevision + 5}"` },
      )
      .expect(412);
    expect((await w.seat(w.alice, team.id, 'api')).state).toBe('active');
  });

  it('request bodies cannot name the tenant, objective or seat', async () => {
    await w.createTeam(w.alice, { ...w.seatsBody(), tenantId: randomUUID() }).expect(400);
    const api = seatOf('api');
    await w.dave
      .post(
        `/v1/teams/${team.id}/seats/${api.id}/controls`,
        { kind: 'pause', clientRequestId: `ctl-${randomUUID()}`, seatId: randomUUID() },
        { ...w.h, 'If-Match': `"${api.version}"` },
      )
      .expect(400);
  });
});
