import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GatewayClaimed,
  GatewayConnectionRecorded,
  GatewayModeTest,
  GatewayPairingIssued,
  GatewayPeer,
  GatewayRevocation,
  GatewayWorkerRoutes,
  InstallationGateways,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { POOL_ENV, machines, sha, type Machine } from '../support/cli-inventory.js';
import { claimBody, gatewayWorker, parsePairing } from '../support/gateway-pairing.js';

/**
 * Cowork 12c / ADR-0241: pair, observe, test and revoke a remote OpenClaw gateway route on an
 * enrolled private installation. An owner approves a wss:// endpoint and receives a single-use,
 * five-minute pairing text; the installation claims it with its own credential after observing
 * the peer certificate; reconnects are checked against the route's revision and generations; a
 * disconnect or revocation fences everything pinned to the old generation. Mode tests are
 * recorded `refused` (live remote use is not qualified) and nothing is dispatched. Real
 * PostgreSQL with RLS, Keycloak tokens, HTTPS pool endpoints; no gateway runs.
 */
const K1 = randomBytes(32).toString('base64');
let db: TestDatabase;
let api: RustTestApi;
let m: ReturnType<typeof machines>;
let w: ReturnType<typeof gatewayWorker>;
let alice: ApiClient; // owner
let p: Portfolio;
let h: Record<string, string>;
const PEER = sha('a');
const OTHER_PEER = sha('b');

const q = async (text: string, values: unknown[] = []) => (await db.su.query(text, values)).rows;
async function pool(name: string) {
  const issued = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name }, h).expect(201)).body,
  );
  return { id: issued.id, token: issued.token ?? '' };
}
async function online(poolToken: string) {
  const inst = await m.install(poolToken);
  const token = await m.credential(inst);
  await m.heartbeat(token).expect(200);
  return { inst, token };
}
const base = (poolId: string, inst: Machine) =>
  `/v1/worker-pools/${poolId}/installations/${inst.id}/gateways`;
async function challenge(poolId: string, inst: Machine, o: Record<string, unknown> = {}) {
  const r = await alice.post(
    base(poolId, inst),
    { endpoint: 'wss://GW.example.com:443/', label: 'Home gateway', credentialSecret: null, ...o },
    h,
  );
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return GatewayPairingIssued.parse(r.body);
}
async function claim(token: string, inst: Machine, text: string, identity = PEER) {
  const r = await w.claim(token, inst.id, claimBody(text, identity));
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return GatewayClaimed.parse(r.body);
}
async function detail(poolId: string, inst: Machine, peer: string) {
  return GatewayPeer.parse((await alice.get(`${base(poolId, inst)}/${peer}`, h).expect(200)).body);
}
async function report(
  token: string,
  inst: Machine,
  peer: string,
  at: { revision: number; generation: number; installationGeneration: number },
  outcome = 'connected',
  identity: string | null = PEER,
) {
  const r = await w.connection(token, inst.id, {
    peerId: peer,
    revision: at.revision,
    generation: at.generation,
    installationGeneration: at.installationGeneration,
    outcome,
    observedIdentity: identity,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return GatewayConnectionRecorded.parse(r.body);
}
const revoke = (poolId: string, inst: Machine, peer: string, kind: string, gen: number) =>
  alice.post(
    `${base(poolId, inst)}/${peer}/revocation`,
    { kind, reason: `${kind} by the test`, expectedGeneration: gen },
    h,
  );
const modeTest = (
  poolId: string,
  inst: Machine,
  peer: string,
  revision: number,
  generation: number,
  key?: string,
) =>
  alice.post(
    `${base(poolId, inst)}/${peer}/tests`,
    { mode: 'default', autonomy: 'supervised', revision, generation },
    key ? { ...h, 'Idempotency-Key': key } : h,
  );
const counts = async () =>
  (
    await q(
      `SELECT (SELECT count(*) FROM pool_jobs)::int AS jobs, (SELECT count(*) FROM agent_runs)::int AS runs`,
    )
  )[0];

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, {
    env: { ...POOL_ENV, SECRET_STORE_MASTER_KEY_REF: 'env:TEST_VAULT_K1', TEST_VAULT_K1: K1 },
  });
  m = machines(api);
  w = gatewayWorker(api);
  alice = await api.as('alice@alpha.test');
  const tenant = await createTenant(alice, 'gw-pair');
  h = { 'X-Tenant-Id': tenant };
  p = await seedPortfolio(alice, tenant);
  await alice.put(`/v1/companies/${p.company}/secrets/GW_TOKEN`, { value: 'g-1' }, h).expect(201);
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('gateway pairing (ADR-0241)', () => {
  it('pairs an approved endpoint once, from the installation, and stores only the nonce digest', async () => {
    const pl = await pool('pair');
    const { inst, token } = await online(pl.token);
    const before = await counts();
    const c = await challenge(pl.id, inst, { credentialSecret: 'GW_TOKEN' });
    expect(c.endpoint).toBe('wss://gw.example.com');
    const pt = parsePairing(c.pairingText);
    expect(pt).toMatchObject({
      tag: 'aicos-gateway-pair/v1',
      installation: inst.id,
      challenge: c.challengeId,
      endpoint: 'wss://gw.example.com',
    });
    expect(c.route).toMatchObject({ status: 'pending', state: 'awaitingClaim', revision: 0 });
    expect(c.route.openChallenge?.challengeId).toBe(c.challengeId);
    const stored = JSON.stringify(await q('SELECT * FROM gateway_challenges'));
    expect(stored).not.toContain(pt.nonce);

    const claimed = await claim(token, inst, c.pairingText);
    expect(claimed).toMatchObject({
      outcome: 'claimed',
      peerId: c.peerId,
      revision: 1,
      generation: 1,
    });
    const d = await detail(pl.id, inst, c.peerId);
    expect(d).toMatchObject({ status: 'paired', state: 'paired', revision: 1, fence: null });
    expect(d.pinned).toMatchObject({
      revision: 1,
      peerIdentity: PEER,
      transport: 'wss',
      protocol: null,
      challengeDigest: c.challengeDigest,
      credentialReferences: [{ secretName: 'GW_TOKEN', version: 1 }],
    });
    expect(d.openChallenge).toBeNull();
    // Nothing is confirmed before the installation reports a reconnect.
    expect(d.checks.find((k) => k.check === 'peerIdentityConfirmed')).toMatchObject({
      met: false,
      observedBy: 'notObserved',
    });
    expect(d.modes).toEqual([
      expect.objectContaining({ mode: 'default', certified: false, eligibleNow: false }),
    ]);

    const routes = GatewayWorkerRoutes.parse((await w.routes(token, inst.id).expect(200)).body);
    expect(routes.routes).toEqual([
      expect.objectContaining({ peerId: c.peerId, revision: 1, peerIdentity: PEER }),
    ]);
    const at = routes.routes[0]!;
    expect(await report(token, inst, c.peerId, at)).toMatchObject({ outcome: 'recorded' });
    const after = await detail(pl.id, inst, c.peerId);
    expect(after.connection).toMatchObject({ outcome: 'connected', observedIdentity: PEER });
    expect(after.checks.find((k) => k.check === 'peerIdentityConfirmed')).toMatchObject({
      met: true,
      observedBy: 'customerHost',
    });

    const list = InstallationGateways.parse(
      (await alice.get(base(pl.id, inst), h).expect(200)).body,
    );
    expect(list.liveUse.enabled).toBe(false);
    expect(list.peers.map((x) => x.id)).toEqual([c.peerId]);
    expect(await counts()).toEqual(before);
  });

  it('a challenge is single-use: a replay and a simultaneous claim are refused', async () => {
    const pl = await pool('replay');
    const { inst, token } = await online(pl.token);
    const c = await challenge(pl.id, inst);
    const both = await Promise.all([
      w.claim(token, inst.id, claimBody(c.pairingText, PEER)),
      w.claim(token, inst.id, claimBody(c.pairingText, PEER)),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409)!.body.code).toBe('gateway_challenge_replayed');
    const again = await w.claim(token, inst.id, claimBody(c.pairingText, PEER)).expect(409);
    expect(again.body.code).toBe('gateway_challenge_replayed');
    expect(await q('SELECT 1 FROM gateway_claims WHERE peer_id=$1', [c.peerId])).toHaveLength(1);
    // A wrong nonce reveals nothing about the challenge.
    const wrong = await w
      .claim(token, inst.id, claimBody(c.pairingText, PEER, { nonce: 'b'.repeat(43) }))
      .expect(409);
    expect(wrong.body.code).toBe('gateway_challenge_unknown');
  });

  it('only the challenged installation claims, never another installation or the pool token', async () => {
    const pl = await pool('wrong-installation');
    const { inst, token } = await online(pl.token);
    const other = await online(pl.token);
    const c = await challenge(pl.id, inst);
    const mismatch = await w
      .claim(other.token, inst.id, claimBody(c.pairingText, PEER))
      .expect(409);
    expect(mismatch.body.code).toBe('installation_mismatch');
    const own = await w
      .claim(other.token, other.inst.id, claimBody(c.pairingText, PEER))
      .expect(409);
    expect(own.body.code).toBe('gateway_challenge_unknown');
    const shared = await w.claim(pl.token, inst.id, claimBody(c.pairingText, PEER)).expect(409);
    expect(shared.body.code).toBe('installation_mismatch');
    await w.claim(null, inst.id, claimBody(c.pairingText, PEER)).expect(401);
    expect((await w.routes(other.token, inst.id).expect(409)).body.code).toBe(
      'installation_mismatch',
    );
    // The challenge is still open for its own installation.
    await claim(token, inst, c.pairingText);
  });

  it('refuses an expired challenge and an unapproved endpoint or redirect', async () => {
    const pl = await pool('expiry');
    const { inst, token } = await online(pl.token);
    const c = await challenge(pl.id, inst);
    // Age the challenge past its expiry (the guard keeps a challenge's bound fields immutable,
    // so the superuser bypasses triggers for this one arrangement).
    await db.su.query('BEGIN');
    await db.su.query('SET LOCAL session_replication_role = replica');
    await db.su.query(
      `UPDATE gateway_challenges SET created_at = now() - interval '6 minutes',
              expires_at = now() - interval '1 minute' WHERE id = $1`,
      [c.challengeId],
    );
    await db.su.query('COMMIT');
    const expired = await w.claim(token, inst.id, claimBody(c.pairingText, PEER)).expect(409);
    expect(expired.body.code).toBe('gateway_challenge_expired');
    expect((await detail(pl.id, inst, c.peerId)).state).toBe('challengeExpired');

    const c2 = await challenge(pl.id, inst);
    expect(c2.peerId).toBe(c.peerId);
    const elsewhere = await w
      .claim(
        token,
        inst.id,
        claimBody(c2.pairingText, PEER, { endpoint: 'wss://evil.example.com' }),
      )
      .expect(409);
    expect(elsewhere.body.code).toBe('gateway_endpoint_unapproved');
    // The refused challenge is cancelled: the genuine claim afterwards is refused too.
    const closed = await w.claim(token, inst.id, claimBody(c2.pairingText, PEER)).expect(409);
    expect(closed.body.code).toBe('gateway_challenge_closed');

    const c3 = await challenge(pl.id, inst);
    const redirected = await w
      .claim(token, inst.id, claimBody(c3.pairingText, PEER, { redirected: true }))
      .expect(409);
    expect(redirected.body.code).toBe('gateway_endpoint_unapproved');
    expect(await q('SELECT 1 FROM gateway_claims WHERE peer_id=$1', [c.peerId])).toHaveLength(0);

    // A newer challenge supersedes the open one.
    const c4 = await challenge(pl.id, inst);
    const c5 = await challenge(pl.id, inst);
    const superseded = await w.claim(token, inst.id, claimBody(c4.pairingText, PEER)).expect(409);
    expect(superseded.body.code).toBe('gateway_challenge_closed');
    await claim(token, inst, c5.pairingText);

    for (const endpoint of ['ws://gw.example.com', 'wss://u:p@gw.example.com', 'wss://gw/?t=1'])
      await alice
        .post(base(pl.id, inst), { endpoint, label: 'x', credentialSecret: null }, h)
        .expect(400);
  });

  it('a changed peer identity is sticky until a fresh pairing pins the next revision', async () => {
    const pl = await pool('identity');
    const { inst, token } = await online(pl.token);
    const c = await challenge(pl.id, inst);
    const cl = await claim(token, inst, c.pairingText);
    const at = { revision: 1, generation: 1, installationGeneration: cl.installationGeneration };
    // The worker is told at once that the route is fenced; the report is kept as evidence.
    expect(await report(token, inst, c.peerId, at, 'connected', OTHER_PEER)).toMatchObject({
      outcome: 'fenced',
      reason: 'identity_changed',
    });
    let d = await detail(pl.id, inst, c.peerId);
    expect(d.state).toBe('identityChanged');
    expect(d.fence).toBe('identity_changed');
    // A later report of the pinned identity does not restore the route.
    expect(await report(token, inst, c.peerId, at)).toMatchObject({
      outcome: 'fenced',
      reason: 'identity_changed',
    });
    const fenced = await modeTest(pl.id, inst, c.peerId, 1, 1).expect(409);
    expect(fenced.body.code).toBe('gateway_route_fenced');

    const again = await challenge(pl.id, inst);
    expect(again.peerId).toBe(c.peerId);
    expect((await claim(token, inst, again.pairingText, OTHER_PEER)).revision).toBe(2);
    d = await detail(pl.id, inst, c.peerId);
    expect(d).toMatchObject({ state: 'paired', revision: 2, fence: null });
    expect(d.pinned?.peerIdentity).toBe(OTHER_PEER);
    // Reports pinned to the old revision are fenced.
    expect(await report(token, inst, c.peerId, at)).toMatchObject({
      outcome: 'fenced',
      reason: 'repaired',
    });
  });

  it('records each mode test as refused against the reviewed revision and generation', async () => {
    const pl = await pool('tests');
    const { inst, token } = await online(pl.token);
    const c = await challenge(pl.id, inst);
    const cl = await claim(token, inst, c.pairingText);
    await report(token, inst, c.peerId, {
      revision: 1,
      generation: 1,
      installationGeneration: cl.installationGeneration,
    });
    const before = await counts();
    const t = GatewayModeTest.parse(
      (await modeTest(pl.id, inst, c.peerId, 1, 1, 'gw-test-key-1').expect(201)).body,
    );
    expect(t).toMatchObject({ outcome: 'refused', code: 'transport_unqualified', revision: 1 });
    expect(t.checks.filter((k) => !k.met).map((k) => k.check)).toEqual([
      'liveTransportQualified',
      'brokerMediation',
    ]);
    const replay = await modeTest(pl.id, inst, c.peerId, 1, 1, 'gw-test-key-1').expect(201);
    expect(replay.body.id).toBe(t.id);
    expect((await modeTest(pl.id, inst, c.peerId, 2, 1).expect(412)).body.code).toBeDefined();
    await alice
      .post(
        `${base(pl.id, inst)}/${c.peerId}/tests`,
        { mode: 'unadvertised', autonomy: 'supervised', revision: 1, generation: 1 },
        h,
      )
      .expect(400);
    expect(await counts()).toEqual(before);
    // The database admits only refused tests from the API role.
    expect((await detail(pl.id, inst, c.peerId)).tests.map((x) => x.id)).toEqual([t.id]);
  });

  it('disconnect and revoke fence the old generation; restart and resume cannot restore it', async () => {
    const pl = await pool('revoke');
    const { inst, token } = await online(pl.token);
    const c = await challenge(pl.id, inst);
    const cl = await claim(token, inst, c.pairingText);
    const old = { revision: 1, generation: 1, installationGeneration: cl.installationGeneration };

    await revoke(pl.id, inst, c.peerId, 'disconnect', 2).expect(412);
    const dis = GatewayRevocation.parse(
      (await revoke(pl.id, inst, c.peerId, 'disconnect', 1).expect(200)).body,
    );
    expect(dis).toMatchObject({ kind: 'disconnect', generation: 2, outcome: 'recorded' });
    expect((await revoke(pl.id, inst, c.peerId, 'disconnect', 2).expect(409)).body.code).toBe(
      'gateway_route_disconnected',
    );
    expect((await detail(pl.id, inst, c.peerId)).state).toBe('disconnected');
    // The worker's reconnect under the old generation is fenced; it no longer lists the route.
    expect(await report(token, inst, c.peerId, old)).toMatchObject({
      outcome: 'fenced',
      reason: 'generation_stale',
    });
    expect(
      GatewayWorkerRoutes.parse((await w.routes(token, inst.id).expect(200)).body).routes,
    ).toEqual([]);
    // A restarted installation (fresh credential) resuming the old generation is fenced too.
    const fresh = await m.credential(inst);
    await m.heartbeat(fresh).expect(200);
    expect(await report(fresh, inst, c.peerId, old)).toMatchObject({ outcome: 'fenced' });
    expect(await report(fresh, inst, c.peerId, { ...old, generation: 2 })).toMatchObject({
      outcome: 'fenced',
      reason: 'not_paired',
    });

    // A fresh pairing restores the route at the new generation.
    const again = await challenge(pl.id, inst);
    expect(again.generation).toBe(2);
    expect(await claim(token, inst, again.pairingText)).toMatchObject({
      revision: 2,
      generation: 2,
    });

    // A revocation while a challenge is open cancels it; revoke is terminal and idempotent.
    const pending = await challenge(pl.id, inst);
    const rv = GatewayRevocation.parse(
      (await revoke(pl.id, inst, c.peerId, 'revoke', 2).expect(200)).body,
    );
    expect(rv).toMatchObject({ kind: 'revoke', generation: 3, outcome: 'recorded' });
    const closed = await w.claim(token, inst.id, claimBody(pending.pairingText, PEER)).expect(409);
    expect(closed.body.code).toBe('gateway_challenge_closed');
    const repeat = GatewayRevocation.parse(
      (await revoke(pl.id, inst, c.peerId, 'revoke', 1).expect(200)).body,
    );
    expect(repeat).toMatchObject({ outcome: 'alreadyRevoked', revokedAt: rv.revokedAt });
    expect((await revoke(pl.id, inst, c.peerId, 'disconnect', 3).expect(409)).body.code).toBe(
      'gateway_route_revoked',
    );
    expect((await modeTest(pl.id, inst, c.peerId, 2, 2).expect(409)).body.code).toBe(
      'gateway_route_revoked',
    );
    const d = await detail(pl.id, inst, c.peerId);
    expect(d).toMatchObject({ status: 'revoked', state: 'revoked', fence: 'revoked' });
    expect(d.revocations.map((r) => r.kind)).toEqual(['revoke', 'disconnect']);
    // Evidence stays: both claims remain.
    expect(
      await q('SELECT revision FROM gateway_claims WHERE peer_id=$1 ORDER BY revision', [c.peerId]),
    ).toEqual([{ revision: 1 }, { revision: 2 }]);
    // The endpoint can be approved again only as a new route.
    const next = await challenge(pl.id, inst);
    expect(next.peerId).not.toBe(c.peerId);
  });

  it('a revoked installation fences its routes and cannot pair', async () => {
    const pl = await pool('installation-revoked');
    const { inst, token } = await online(pl.token);
    const c = await challenge(pl.id, inst);
    const cl = await claim(token, inst, c.pairingText);
    await alice
      .post(`/v1/worker-pools/${pl.id}/installations/${inst.id}/revoke`, undefined, {
        ...h,
        'If-Match': `"${cl.installationGeneration}"`,
      })
      .expect(200);
    const d = await detail(pl.id, inst, c.peerId);
    expect(d.state).toBe('installationRevoked');
    expect(d.fence).toBe('installation_revoked');
    expect(d.checks.find((k) => k.check === 'installationActive')?.met).toBe(false);
    const r = await alice
      .post(
        base(pl.id, inst),
        { endpoint: 'wss://gw2.example.com', label: 'x', credentialSecret: null },
        h,
      )
      .expect(409);
    expect(r.body.code).toBe('gateway_installation_inactive');
  });
});
