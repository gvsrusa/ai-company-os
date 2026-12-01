import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import type pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  InvitationCreated,
  WorkerInstallation,
  WorkerInstallationChallenge,
  WorkerInstallationCredential,
  WorkerInstallationEnrolled,
  WorkerInstallationList,
  WorkerPool,
  WorkerPoolIssued,
  WorkerPoolJob,
  WorkerPoolJobRenewed,
} from '@aicos/contracts';
import { PRIVATE_WORKER_REQUIRED } from '@aicos/domain';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0195: each private worker installation enrolls once with the pool token and its own
 * Ed25519 key, then proves possession of the key for every short-lived credential. Leases,
 * renewals, results, failures and stop reports answer only to the installation that leased the
 * job; one installation is revoked while its sibling keeps working, and its retired key never
 * enrolls again. The shared token keeps working until the owner turns it off, and leases from
 * before installation identity stay `unavailable`. Owners and admins change things; members,
 * auditors, other tenants and stale or missing If-Match change nothing. Real PostgreSQL with
 * RLS, Keycloak tokens and the HTTPS pool endpoints; jobs are placed by the test as the platform
 * worker would.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const VERSION = PRIVATE_WORKER_REQUIRED;
const env = { POOL_HEARTBEAT_LIMIT_PER_MIN: '5000', POOL_HEARTBEAT_IP_LIMIT_PER_MIN: '20000' };

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const machine = (path: string, body?: object) => {
  const r = request(api.server).post(path);
  return body === undefined ? r : r.send(body);
};

// ------------------------------------------------------------------ an installation, as a worker
interface Machine {
  id: string;
  key: KeyObject;
  publicKey: string;
}
function newKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { key: privateKey, publicKey: publicKey.export({ format: 'jwk' }).x as string };
}
const enroll = (poolToken: string, publicKey: string) =>
  machine('/v1/worker-pools/installations', { publicKey, version: VERSION }).set(
    'Authorization',
    `Bearer ${poolToken}`,
  );
async function install(poolToken: string): Promise<Machine> {
  const k = newKey();
  const r = await enroll(poolToken, k.publicKey);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return { id: WorkerInstallationEnrolled.parse(r.body).installationId, ...k };
}
const message = (id: string, challenge: string) =>
  Buffer.from(`aicos-installation-credential/v1\n${id}\n${challenge}`);
async function challengeFor(id: string) {
  const r = await machine(`/v1/worker-pools/installations/${id}/challenge`);
  return r;
}
/** Proof of possession: sign a fresh challenge with `signer` (normally the installation's key). */
async function prove(m: Machine, signer: KeyObject = m.key) {
  const c = await challengeFor(m.id);
  expect(c.status, JSON.stringify(c.body)).toBe(200);
  const { challenge } = WorkerInstallationChallenge.parse(c.body);
  return {
    challenge,
    response: await machine(`/v1/worker-pools/installations/${m.id}/credentials`, {
      challenge,
      signature: sign(null, message(m.id, challenge), signer).toString('base64url'),
    }),
  };
}
async function credential(m: Machine) {
  const { response } = await prove(m);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return WorkerInstallationCredential.parse(response.body).token;
}
/** The pool endpoints with one bearer (an installation credential or the shared pool token). */
const as = (bearer: string) => {
  const call = (path: string, body: object) =>
    machine(path, body).set('Authorization', `Bearer ${bearer}`);
  return {
    heartbeat: () => call('/v1/worker-pools/heartbeat', { version: VERSION }),
    lease: () => call('/v1/worker-pools/jobs/lease', { version: VERSION, waitSeconds: 0 }),
    renew: (jobId: string, leaseId: string) =>
      call(`/v1/worker-pools/jobs/${jobId}/renew`, { leaseId }),
    result: (jobId: string, leaseId: string) =>
      call(`/v1/worker-pools/jobs/${jobId}/result`, { leaseId, result: { ok: true } }),
    fail: (jobId: string, leaseId: string) =>
      call(`/v1/worker-pools/jobs/${jobId}/fail`, {
        leaseId,
        errorType: 'PoolJobFailed',
        message: 'nope',
        retryable: false,
      }),
    stopped: (jobId: string, leaseId: string) =>
      call(`/v1/worker-pools/jobs/${jobId}/stopped`, {
        leaseId,
        reason: 'renewal_refused',
        confirmedLeaseExpiresAt: null,
        mutations: [],
        version: VERSION,
      }),
  };
};
async function leased(bearer: string) {
  const r = await as(bearer).lease();
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return WorkerPoolJob.parse(r.body);
}

// ------------------------------------------------------------------ pools, runs and jobs
async function pool(name: string) {
  const issued = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name }, h).expect(201)).body,
  );
  // Runs start only on a pool seen online at a supported version.
  await as(issued.token ?? '')
    .heartbeat()
    .expect(200);
  const agentId = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: name,
          name,
          roleTitle: 'Engineer',
          instructions: 'Change it.',
          allowedTools: ['task_details'],
          modelRoutes: ['test:scripted'],
          workerPoolId: issued.id,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  return { id: issued.id, token: issued.token ?? '', agentId };
}
type Pool = Awaited<ReturnType<typeof pool>>;
let runs = 0;
/** One open job of a fresh queued run of the pool's engineer, as the platform worker places it. */
async function placeJob(pl: Pool) {
  runs += 1;
  const t = (
    await alice
      .post(
        `/v1/projects/${p.analyticsProject}/tasks`,
        { title: `Job ${runs}`, description: 'Do it.', acceptanceCriteria: ['Done'] },
        h,
      )
      .expect(201)
  ).body;
  await alice
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
    .expect(200);
  const started = await alice.post(`/v1/tasks/${t.id}/runs`, { agentId: pl.agentId }, h);
  expect(started.status, JSON.stringify(started.body)).toBe(202);
  const runId = AgentRun.parse(started.body).id;
  const [r] = await q<{ id: string }>(
    `INSERT INTO pool_jobs (tenant_id, company_id, pool_id, run_id, seq, kind, input)
     VALUES ($1, $2, $3, $4, 1, 'run_tests', '{}'::jsonb) RETURNING id`,
    [tenant, p.company, pl.id, runId],
  );
  return r!.id;
}
/** The platform's own lease runs out (as it would 60 s after the last renewal). */
const runOut = (jobId: string) =>
  q(`UPDATE pool_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [jobId]);
const jobRow = async (jobId: string) =>
  (
    await q<{ status: string; installation_id: string | null; attempts: number }>(
      `SELECT status, installation_id::text, attempts FROM pool_jobs WHERE id = $1`,
      [jobId],
    )
  )[0]!;
const installations = async (pl: Pool, who = alice, headers = h) =>
  WorkerInstallationList.parse(
    (await who.get(`/v1/worker-pools/${pl.id}/installations`, headers).expect(200)).body,
  );
const revokePath = (pl: Pool, m: Machine) =>
  `/v1/worker-pools/${pl.id}/installations/${m.id}/revoke`;
const setAccess = (
  pl: Pool,
  v: number,
  body: { sharedTokenJobs: boolean; enrollmentOpen: boolean },
  who = alice,
  headers: Record<string, string> = ifm(v),
) => who.put(`/v1/worker-pools/${pl.id}/access`, body, headers);

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { env });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'installations');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'installations-other') };
  for (const [who, role] of [
    [dave, 'member'],
    [carol, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 4,
        maxToolCalls: 4,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 600,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('private worker installation identity (ADR-0195)', () => {
  it('enrolls each installation with its own key; a credential needs proof of possession, not a self-reported id', async () => {
    const pl = await pool('enroll');
    // Two installations of the same version get distinct principals.
    const a = await install(pl.token);
    const b = await install(pl.token);
    expect(a.id).not.toBe(b.id);
    // Re-enrolling the same key (a restart before the id was saved) returns the same installation.
    const again = await enroll(pl.token, a.publicKey).expect(200);
    expect(again.body.installationId).toBe(a.id);
    // Enrollment needs the pool token; an installation credential never enrolls another key.
    const aToken = await credential(a);
    await enroll(aToken, newKey().publicKey).expect(401);
    await enroll('aicos_pool_' + 'x'.repeat(43), newKey().publicKey).expect(401);
    await enroll(pl.token, 'not-a-key').expect(400);

    // Knowing A's id is not enough: B's key cannot answer A's challenge.
    const forged = await prove(a, b.key);
    expect(forged.response.status).toBe(401);
    // A challenge is single use.
    const { challenge, response } = await prove(a);
    expect(response.status).toBe(200);
    await machine(`/v1/worker-pools/installations/${a.id}/credentials`, {
      challenge,
      signature: sign(null, message(a.id, challenge), a.key).toString('base64url'),
    }).expect(401);
    // An unknown installation gets no challenge; a self-reported identity field is rejected.
    await machine(
      `/v1/worker-pools/installations/00000000-0000-4000-8000-000000000000/challenge`,
    ).expect(401);
    await machine('/v1/worker-pools/jobs/lease', {
      version: VERSION,
      installationId: a.id,
    })
      .set('Authorization', `Bearer ${pl.token}`)
      .expect(400);

    // Credentials are short-lived and each installation rotates its own: A's rotation leaves B's
    // credential (and A's previous one, until it expires) valid.
    const issued = WorkerInstallationCredential.parse(response.body);
    expect(issued.expiresInSeconds).toBe(900);
    expect(Date.parse(issued.expiresAt) - Date.now()).toBeLessThanOrEqual(900_000);
    const bToken = await credential(b);
    const aRotated = await credential(a);
    expect(new Set([aToken, issued.token, aRotated, bToken]).size).toBe(4);
    for (const t of [aToken, aRotated, bToken]) await as(t).heartbeat().expect(200);
    // An expired credential no longer works.
    await q(
      `UPDATE worker_installation_credentials SET expires_at = now() - interval '1 second', issued_at = now() - interval '1 hour'
        WHERE installation_id = $1`,
      [a.id],
    );
    await as(aRotated).heartbeat().expect(401);
    await as(bToken).heartbeat().expect(200);

    const list = await installations(pl);
    expect(list.items.map((i) => i.id)).toEqual([a.id, b.id]);
    expect(list.items.every((i) => i.status === 'active' && i.enrolledVersion === VERSION)).toBe(
      true,
    );
    expect(list.items.find((i) => i.id === a.id)!.credentialExpiresAt).toBeNull();
    expect(list.items.find((i) => i.id === b.id)!.credentialExpiresAt).not.toBeNull();
    // The digest of a credential is never readable by the API role.
    const leak = await db.su.query(
      `SELECT has_column_privilege('app_runtime', 'worker_installation_credentials', 'token_sha256', 'SELECT') AS can`,
    );
    expect(leak.rows[0].can).toBe(false);
  });

  it('binds leases, renewals, results, failures and stop reports to the installation that leased the job', async () => {
    const pl = await pool('bind');
    const a = await install(pl.token);
    const b = await install(pl.token);
    const [aT, bT] = [await credential(a), await credential(b)];
    const jobId = await placeJob(pl);
    const job = await leased(aT);
    expect(job.jobId).toBe(jobId);
    expect(await jobRow(jobId)).toMatchObject({ status: 'leased', installation_id: a.id });

    // B (and the shared token) present A's lease: refused, nothing changes.
    for (const t of [bT, pl.token]) {
      const w = as(t);
      for (const r of [
        await w.renew(jobId, job.leaseId),
        await w.result(jobId, job.leaseId),
        await w.fail(jobId, job.leaseId),
        await w.stopped(jobId, job.leaseId),
      ]) {
        expect(r.status, JSON.stringify(r.body)).toBe(409);
        expect(r.body.code).toBe('installation_mismatch');
      }
    }
    expect(await jobRow(jobId)).toMatchObject({ status: 'leased', installation_id: a.id });
    expect(await q(`SELECT 1 FROM pool_job_stop_reports WHERE job_id = $1`, [jobId])).toHaveLength(
      0,
    );

    // A renews and answers.
    WorkerPoolJobRenewed.parse((await as(aT).renew(jobId, job.leaseId).expect(200)).body);
    await as(aT).stopped(jobId, job.leaseId).expect(200);
    await as(aT).result(jobId, job.leaseId).expect(204);
    expect(
      await q(
        `SELECT installation_id::text, lease_principal FROM pool_job_attempts WHERE job_id = $1`,
        [jobId],
      ),
    ).toEqual([{ installation_id: a.id, lease_principal: 'installation' }]);
    expect(
      await q(`SELECT installation_id::text FROM pool_job_stop_reports WHERE job_id = $1`, [jobId]),
    ).toEqual([{ installation_id: a.id }]);
    // A failure also answers only to its holder.
    const j2 = await placeJob(pl);
    const l2 = await leased(bT);
    expect(l2.jobId).toBe(j2);
    expect((await as(aT).fail(j2, l2.leaseId)).body.code).toBe('installation_mismatch');
    await as(bT).fail(j2, l2.leaseId).expect(204);
  });

  it('revokes one installation: it loses access at once, its sibling keeps working, the owner sees when its leases run out, and its key never enrolls again', async () => {
    const pl = await pool('revoke-one');
    const a = await install(pl.token);
    const b = await install(pl.token);
    const [aT, bT] = [await credential(a), await credential(b)];
    const j1 = await placeJob(pl);
    const held = await leased(aT);
    expect(held.jobId).toBe(j1);

    const before = (await installations(pl)).items.find((i) => i.id === a.id)!;
    expect(before.heldLeases).toEqual([
      { jobId: j1, attempt: 1, leaseExpiresAt: held.leaseExpiresAt },
    ]);
    const revoked = await alice.post(revokePath(pl, a), undefined, ifm(before.version));
    expect(revoked.status, JSON.stringify(revoked.body)).toBe(200);
    const dto = WorkerInstallation.parse(revoked.body);
    expect(dto).toMatchObject({ id: a.id, status: 'revoked', version: 2, online: false });
    expect(revoked.headers.etag).toBe('"2"');
    // Pending expiry of the job it held: not renewed any more, offered again once it runs out.
    expect(dto.heldLeases).toEqual([
      { jobId: j1, attempt: 1, leaseExpiresAt: held.leaseExpiresAt },
    ]);

    // A: every credential, renewal, result, new lease and challenge is refused.
    const w = as(aT);
    for (const r of [
      await w.renew(j1, held.leaseId),
      await w.result(j1, held.leaseId),
      await w.lease(),
      await w.heartbeat(),
      await w.stopped(j1, held.leaseId),
    ])
      expect(r.status).toBe(401);
    expect((await challengeFor(a.id)).status).toBe(401);
    // Its retired key never enrolls again, with the old shared token or otherwise.
    const retry = await enroll(pl.token, a.publicKey);
    expect(retry.status).toBe(409);
    expect(retry.body.code).toBe('installation_key_retired');

    // B keeps working, and takes A's job once A's lease runs out (never reassigned before).
    await as(bT).heartbeat().expect(200);
    expect((await as(bT).lease()).status).toBe(204);
    await runOut(j1);
    const taken = await leased(bT);
    expect(taken).toMatchObject({ jobId: j1, attempt: 2 });
    await as(bT).result(j1, taken.leaseId).expect(204);
    // A fresh credential for B still works; the history shows who held each lease.
    await as(await credential(b))
      .heartbeat()
      .expect(200);
    const list = await installations(pl);
    expect(list.items.map((i) => [i.id, i.status])).toEqual([
      [a.id, 'revoked'],
      [b.id, 'active'],
    ]);
    expect(
      list.recentLeases
        .filter((l) => l.jobId === j1)
        .map((l) => [l.attempt, l.holder, l.installationId]),
    ).toEqual([
      [2, 'installation', b.id],
      [1, 'installation', a.id],
    ]);
    // An already revoked installation cannot be revoked again.
    const twice = await alice.post(revokePath(pl, a), undefined, ifm(2));
    expect(twice.status).toBe(409);
  });

  it('refuses revocation to members, auditors, other tenants and stale or missing If-Match', async () => {
    const pl = await pool('revoke-roles');
    const a = await install(pl.token);
    const aT = await credential(a);
    for (const [who, headers, status] of [
      [dave, ifm(1), 403],
      [carol, ifm(1), 403],
      [bob, { ...bh, 'If-Match': '"1"' }, 404],
      [alice, ifm(7), 412],
      [alice, h, 428],
    ] as const) {
      const r = await who.post(revokePath(pl, a), undefined, headers);
      expect(r.status, JSON.stringify(r.body)).toBe(status);
    }
    // Another tenant cannot read the installations either; members and auditors can.
    await bob.get(`/v1/worker-pools/${pl.id}/installations`, bh).expect(404);
    expect((await installations(pl, carol)).changePermitted).toBe(false);
    expect((await installations(pl, dave)).changePermitted).toBe(false);
    expect((await installations(pl)).changePermitted).toBe(true);
    // Nothing changed.
    await as(aT).heartbeat().expect(200);
    expect((await installations(pl)).items[0]).toMatchObject({ status: 'active', version: 1 });
  });

  it('keeps the shared token working until the owner turns it off; historical leases stay unavailable', async () => {
    const pl = await pool('migrate');
    // A legacy worker on the shared token leases and answers as before.
    const legacyJob = await placeJob(pl);
    const legacy = await leased(pl.token);
    expect(legacy.jobId).toBe(legacyJob);
    expect(await jobRow(legacyJob)).toMatchObject({ installation_id: null });
    await as(pl.token).result(legacyJob, legacy.leaseId).expect(204);
    // A lease from before installation identity (no recorded holder) stays unavailable.
    const oldJob = await placeJob(pl);
    const old = await leased(pl.token);
    expect(old.jobId).toBe(oldJob);
    await q(`BEGIN; SET LOCAL session_replication_role = replica;
             UPDATE pool_job_attempts SET lease_principal = NULL WHERE job_id = '${oldJob}';
             COMMIT;`);
    const a = await install(pl.token);
    const aT = await credential(a);
    // The installation cannot answer the legacy lease; the shared token still can.
    expect((await as(aT).renew(oldJob, old.leaseId)).body.code).toBe('installation_mismatch');
    await as(pl.token).renew(oldJob, old.leaseId).expect(200);
    let list = await installations(pl);
    const holders = Object.fromEntries(list.recentLeases.map((l) => [l.jobId, l]));
    expect(holders[legacyJob]).toMatchObject({ holder: 'shared_token', installationId: null });
    expect(holders[oldJob]).toMatchObject({ holder: 'unavailable', installationId: null });
    expect(list).toMatchObject({ sharedTokenJobs: true, enrollmentOpen: true, accessVersion: 1 });

    // Only an owner or admin, with the current access version, turns the shared token off.
    const off = { sharedTokenJobs: false, enrollmentOpen: true };
    for (const [who, headers, status] of [
      [dave, ifm(1), 403],
      [carol, ifm(1), 403],
      [bob, { ...bh, 'If-Match': '"1"' }, 404],
      [alice, ifm(9), 412],
      [alice, h, 428],
    ] as const)
      expect((await setAccess(pl, 1, off, who, headers)).status).toBe(status);
    await as(pl.token).heartbeat().expect(200);
    const saved = await setAccess(pl, 1, off).expect(200);
    expect(WorkerPool.parse(saved.body)).toMatchObject({
      sharedTokenJobs: false,
      enrollmentOpen: true,
      accessVersion: 2,
    });
    expect(saved.headers.etag).toBe('"2"');

    // The shared token no longer heartbeats, leases or answers (also its own earlier lease,
    // which runs out); it still enrolls. Installations keep working.
    const sw = as(pl.token);
    for (const r of [
      await sw.heartbeat(),
      await sw.lease(),
      await sw.renew(oldJob, old.leaseId),
      await sw.stopped(oldJob, old.leaseId),
    ])
      expect(r.status).toBe(401);
    const b = await install(pl.token);
    const next = await placeJob(pl);
    await runOut(oldJob);
    const viaA = await leased(aT);
    expect([oldJob, next]).toContain(viaA.jobId);
    await as(await credential(b))
      .heartbeat()
      .expect(200);

    // Closing enrollment keeps a machine holding the old token (e.g. a revoked one with a new
    // key) from coming back.
    await setAccess(pl, 2, { sharedTokenJobs: false, enrollmentOpen: false }).expect(200);
    const closed = await enroll(pl.token, newKey().publicKey);
    expect(closed.status).toBe(409);
    expect(closed.body.code).toBe('installation_enrollment_closed');
    list = await installations(pl);
    expect(list).toMatchObject({ sharedTokenJobs: false, enrollmentOpen: false, accessVersion: 3 });
    // Historical leases were never assigned to an installation afterwards.
    expect(
      await q(
        `SELECT lease_principal, installation_id FROM pool_job_attempts WHERE job_id = $1 AND attempt = 1`,
        [oldJob],
      ),
    ).toEqual([{ lease_principal: null, installation_id: null }]);
  });

  it('revoking the whole pool ends the shared token and every installation credential', async () => {
    const pl = await pool('revoke-pool');
    const a = await install(pl.token);
    const aT = await credential(a);
    await as(aT).heartbeat().expect(200);
    await as(pl.token).heartbeat().expect(200);
    await alice.post(`/v1/worker-pools/${pl.id}/revoke`, undefined, h).expect(200);
    for (const t of [aT, pl.token]) {
      expect((await as(t).heartbeat()).status).toBe(401);
      expect((await as(t).lease()).status).toBe(401);
    }
    expect((await challengeFor(a.id)).status).toBe(401);
    expect((await enroll(pl.token, newKey().publicKey)).status).toBe(401);
    // Access cannot be changed on a revoked pool.
    expect((await setAccess(pl, 1, { sharedTokenJobs: false, enrollmentOpen: false })).status).toBe(
      409,
    );
  });

  it('a lease racing a revocation is either refused or listed among the revoked installation’s held leases', async () => {
    const pl = await pool('race');
    for (let i = 0; i < 4; i += 1) {
      const m = await install(pl.token);
      const t = await credential(m);
      const jobId = await placeJob(pl);
      const [lease, revoke] = await Promise.all([
        as(t).lease(),
        alice.post(revokePath(pl, m), undefined, ifm(1)),
      ]);
      expect(revoke.status).toBe(200);
      const held = WorkerInstallation.parse(revoke.body).heldLeases.map((l) => l.jobId);
      if (lease.status === 200) {
        expect(WorkerPoolJob.parse(lease.body).jobId).toBe(jobId);
        expect(held).toEqual([jobId]);
      } else {
        expect(lease.status).toBe(401);
        expect(held).toEqual([]);
        expect(await jobRow(jobId)).toMatchObject({ status: 'queued', installation_id: null });
      }
      // Either way the job is free for the next round once any lease runs out.
      await q(
        `UPDATE pool_jobs SET status = 'cancelled', lease_expires_at = NULL, finished_at = now() WHERE id = $1`,
        [jobId],
      );
    }
  });
});
