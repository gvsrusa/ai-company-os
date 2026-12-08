import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AcpHandshakeAttempt,
  AcpRegistration,
  AcpRegistrationPreview,
  AcpRegistrationRevocation,
  AcpResolutionRecorded,
  AcpWorkerRegistrations,
  InstallationAcpRegistrations,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { POOL_ENV, machines, sha, type Machine } from '../support/cli-inventory.js';
import {
  acpWorker,
  arrangeAttempt,
  arrangeModeCertification,
} from '../support/acp-registration.js';

/**
 * Cowork 12b / ADR-0236: custom ACP agent registration on an enrolled private installation. An
 * owner registers a structured invocation (path, argument vector, stdio, credential references
 * pinned to secret versions); the installation resolves the executable (metadata only) with its
 * own credential; each handshake attempt is decided on its checks and recorded as refused (live
 * handshakes wait for the 2a/2b proofs) and starts nothing; repair is version-checked and needs a
 * retest; drift and repair lose eligibility; revocation is terminal. Executed outcomes and mode
 * certifications are arranged as the superuser (no login role can record them yet) to exercise
 * the read, the mode matrix and the launch fence. Real PostgreSQL with RLS, Keycloak tokens,
 * HTTPS pool endpoints. No agent binary is executed.
 */
const K1 = randomBytes(32).toString('base64');
let db: TestDatabase;
let api: RustTestApi;
let m: ReturnType<typeof machines>;
let w: ReturnType<typeof acpWorker>;
let alice: ApiClient; // owner
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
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
  `/v1/worker-pools/${poolId}/installations/${inst.id}/acp-registrations`;
const reg = (id: string) => `/v1/acp-registrations/${id}`;
const body = (o: Record<string, unknown> = {}) => ({
  name: 'Acme agent',
  executablePath: '/opt/agents/acme-acp',
  arguments: ['--acp', '--log-level', 'warn'],
  transport: 'stdio',
  credentialReferences: [{ env: 'ACME_API_KEY', secret: 'ACME_KEY' }],
  ...o,
});
const invocation = (o: Record<string, unknown> = {}) => {
  const rest: Record<string, unknown> = { ...body(o) };
  delete rest.name;
  return rest;
};
const repairBody = (expectedRevision: number, o: Record<string, unknown> = {}) => {
  const rest: Record<string, unknown> = { ...body(o) };
  delete rest.name;
  return { expectedRevision, ...rest };
};
async function register(poolId: string, inst: Machine, o: Record<string, unknown> = {}) {
  return AcpRegistration.parse((await alice.post(base(poolId, inst), body(o), h).expect(201)).body);
}
async function view(poolId: string, inst: Machine, id: string) {
  const v = InstallationAcpRegistrations.parse(
    (await alice.get(base(poolId, inst), h).expect(200)).body,
  );
  return v.registrations.find((r) => r.id === id)!;
}
async function resolve(
  token: string,
  inst: Machine,
  r: AcpRegistration | { id: string; revision: number },
  s = sha('a'),
) {
  const res = await w
    .resolve(token, inst.id, {
      registrationId: r.id,
      revision: r.revision,
      status: 'resolved',
      executableSha256: s,
    })
    .expect(200);
  return AcpResolutionRecorded.parse(res.body);
}
const attempt = (id: string, revision: number, s: string | null, key?: string) =>
  alice.post(
    `${reg(id)}/handshake-attempts`,
    { revision, executableSha256: s },
    key ? { ...h, 'Idempotency-Key': key } : h,
  );
const counts = async () =>
  (
    await q<{ jobs: string; runs: string }>(
      `SELECT (SELECT count(*) FROM pool_jobs) AS jobs, (SELECT count(*) FROM agent_runs) AS runs`,
    )
  )[0];
/** The launch fence's answer, as an active member's API transaction would see it. */
async function fence(cert: string, revision: number, invocation: string) {
  const c = new pg.Client({ connectionString: pgUrl('app_runtime', db.name) });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      "SELECT set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true)",
      [ids.alice, tenant],
    );
    const r = await c.query<{ reason: string | null }>(
      'SELECT public.acp_mode_fence($1, $2, $3) AS reason',
      [cert, revision, invocation],
    );
    return r.rows[0]!.reason;
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    await c.end();
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, {
    env: { ...POOL_ENV, SECRET_STORE_MASTER_KEY_REF: 'env:TEST_VAULT_K1', TEST_VAULT_K1: K1 },
  });
  m = machines(api);
  w = acpWorker(api);
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'acp-reg');
  h = { 'X-Tenant-Id': tenant };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);
  await alice.put(`/v1/companies/${p.company}/secrets/ACME_KEY`, { value: 'k-1' }, h).expect(201);
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('custom ACP registration (ADR-0236)', () => {
  it('previews, registers and is resolved by the installation without running anything', async () => {
    const pl = await pool('register');
    const { inst, token } = await online(pl.token);
    const pv = AcpRegistrationPreview.parse(
      (
        await alice
          .post(`${base(pl.id, inst)}/preview`, { registrationId: null, ...invocation() }, h)
          .expect(200)
      ).body,
    );
    expect(pv.basedOnRevision).toBeNull();
    expect(pv.changes).toEqual([]);
    expect(pv.reviewed).toMatchObject({
      executablePath: '/opt/agents/acme-acp',
      arguments: ['--acp', '--log-level', 'warn'],
      adapter: 'acp_stdio',
      protocolVersion: 'acp/1',
      transport: 'stdio',
      credentialReferences: [{ env: 'ACME_API_KEY', secretName: 'ACME_KEY', version: 1 }],
    });
    expect(await q('SELECT 1 FROM acp_registrations')).toHaveLength(0);
    const before = await counts();
    const r = await register(pl.id, inst);
    expect(r).toMatchObject({ state: 'unresolved', revision: 1, canHandshake: true });
    expect(r.current.invocationDigest).toBe(pv.reviewed.invocationDigest);
    expect(r.resolution).toBeNull();
    expect(r.checks.map((c) => [c.check, c.met, c.observedBy])).toEqual([
      ['installationActive', true, 'platform'],
      ['installationOnline', true, 'platform'],
      ['executableResolved', false, 'notObserved'],
      ['transportSupported', true, 'platform'],
      ['credentialReferencesCurrent', true, 'platform'],
      ['isolatingRuntime', false, 'notObserved'],
      ['brokerModelEffects', false, 'notObserved'],
      ['brokerToolEffects', false, 'notObserved'],
      ['credentialCutoff', false, 'notObserved'],
      ['replacementDrain', false, 'notObserved'],
    ]);
    expect(r.fullAuto.offered).toBe(false);
    // The installation lists the path to resolve, and reports the digest it found.
    const listed = AcpWorkerRegistrations.parse((await w.list(token, inst.id).expect(200)).body);
    expect(listed.registrations).toEqual([
      { registrationId: r.id, revision: 1, executablePath: '/opt/agents/acme-acp' },
    ]);
    await resolve(token, inst, r);
    const v = await view(pl.id, inst, r.id);
    expect(v.state).toBe('unchecked');
    expect(v.resolution).toMatchObject({
      status: 'resolved',
      executableSha256: sha('a'),
      current: true,
    });
    expect(v.checks.find((c) => c.check === 'executableResolved')).toMatchObject({
      met: true,
      observedBy: 'customerHost',
    });
    expect(await counts()).toEqual(before);
  });

  it('records a refused handshake for the reviewed resolution and starts nothing', async () => {
    const pl = await pool('handshake');
    const { inst, token } = await online(pl.token);
    const r = await register(pl.id, inst);
    await resolve(token, inst, r);
    const before = await counts();
    const key = `acp-${randomUUID()}`;
    const a = AcpHandshakeAttempt.parse((await attempt(r.id, 1, sha('a'), key).expect(201)).body);
    expect(a).toMatchObject({
      outcome: 'refused',
      code: 'runtime_unqualified',
      revision: 1,
      executableSha256: sha('a'),
      resolutionStatus: 'resolved',
      handshake: null,
      runtime: null,
      exit: null,
      requestedBy: ids.alice,
      invocationDigest: r.current.invocationDigest,
    });
    expect(a.reason).toMatch(/^5 of 10 prerequisites unmet\./);
    // A lost reply replays the same attempt; another body under the key is refused.
    expect((await attempt(r.id, 1, sha('a'), key).expect(201)).body.id).toBe(a.id);
    await attempt(r.id, 1, null, key).expect(422);
    expect(await counts()).toEqual(before);
    expect((await view(pl.id, inst, r.id)).state).toBe('refused');
    // A digest other than the resolved one, or another revision, records nothing.
    await attempt(r.id, 1, sha('b')).expect(412);
    await attempt(r.id, 1, null).expect(412);
    const stale = await attempt(r.id, 2, sha('a')).expect(412);
    expect(stale.body.code).toBe('precondition_failed');
    expect(
      await q('SELECT 1 FROM acp_handshake_attempts WHERE registration_id = $1', [r.id]),
    ).toHaveLength(1);
  });

  it('shows a missing executable and an offline installation, and refuses with them', async () => {
    const pl = await pool('missing');
    const { inst, token } = await online(pl.token);
    const r = await register(pl.id, inst);
    await w
      .resolve(token, inst.id, {
        registrationId: r.id,
        revision: 1,
        status: 'missing',
        executableSha256: null,
      })
      .expect(200);
    expect((await view(pl.id, inst, r.id)).state).toBe('missingExecutable');
    const a = AcpHandshakeAttempt.parse((await attempt(r.id, 1, null).expect(201)).body);
    expect(a).toMatchObject({
      code: 'executable_unresolved',
      executableSha256: null,
      resolutionStatus: 'missing',
    });
    await w
      .resolve(token, inst.id, {
        registrationId: r.id,
        revision: 1,
        status: 'notExecutable',
        executableSha256: null,
      })
      .expect(200);
    expect((await view(pl.id, inst, r.id)).state).toBe('missingExecutable');
    await resolve(token, inst, r);
    await q(
      `UPDATE worker_installations SET last_seen_at = now() - interval '10 minutes' WHERE id = $1`,
      [inst.id],
    );
    expect((await view(pl.id, inst, r.id)).state).toBe('offline');
    const off = AcpHandshakeAttempt.parse((await attempt(r.id, 1, sha('a')).expect(201)).body);
    expect(off.code).toBe('installation_offline');
  });

  it('refuses an unsupported transport and an unknown secret, and nothing is registered', async () => {
    const pl = await pool('invalid');
    const { inst } = await online(pl.token);
    for (const bad of [
      body({ transport: 'websocket' }),
      body({ transport: 'tcp' }),
      body({ arguments: '--acp --yolo' }),
      body({ executablePath: 'acme-acp' }),
      body({ credentialReferences: [{ env: 'LD_PRELOAD', secret: 'ACME_KEY' }] }),
      body({ credentialReferences: [{ env: 'ACME_API_KEY', secret: 'ACME_KEY', value: 'raw' }] }),
      body({ credentialReferences: [{ env: 'ACME_API_KEY', secret: 'NOT_A_SECRET' }] }),
      body({ approved: true }),
    ]) {
      const r = await alice.post(base(pl.id, inst), bad, h).expect(400);
      expect(r.body.code).toBe('validation_failed');
    }
    expect(
      await q('SELECT 1 FROM acp_registrations WHERE installation_id = $1', [inst.id]),
    ).toHaveLength(0);
  });

  it('repairs against the reviewed revision, needs a retest, and keeps earlier receipts', async () => {
    const pl = await pool('repair');
    const { inst, token } = await online(pl.token);
    const r = await register(pl.id, inst);
    await resolve(token, inst, r);
    const first = AcpHandshakeAttempt.parse((await attempt(r.id, 1, sha('a')).expect(201)).body);
    const pv = AcpRegistrationPreview.parse(
      (
        await alice
          .post(
            `${base(pl.id, inst)}/preview`,
            { registrationId: r.id, ...invocation({ arguments: ['--acp'] }) },
            h,
          )
          .expect(200)
      ).body,
    );
    expect(pv.basedOnRevision).toBe(1);
    expect(pv.changes).toEqual([
      { field: 'arguments', from: '["--acp","--log-level","warn"]', to: '["--acp"]' },
    ]);
    // An identical invocation is nothing to repair.
    await alice.post(`${reg(r.id)}/revisions`, repairBody(1), h).expect(400);
    // Two repairs reviewed against revision 1: exactly one lands, the other is stale.
    const results = await Promise.all([
      alice.post(`${reg(r.id)}/revisions`, repairBody(1, { arguments: ['--acp'] }), h),
      alice.post(`${reg(r.id)}/revisions`, repairBody(1, { arguments: ['--acp', '-q'] }), h),
    ]);
    expect(results.map((x) => x.status).sort()).toEqual([201, 412]);
    const repaired = AcpRegistration.parse(results.find((x) => x.status === 201)!.body);
    expect(repaired.revision).toBe(2);
    expect(repaired.repairChanges.map((c) => c.field)).toEqual(['arguments']);
    expect(repaired.current.invocationDigest).not.toBe(r.current.invocationDigest);
    // The new revision is unresolved until the installation resolves it; the old revision's
    // resolution is refused as stale.
    expect(repaired.state).toBe('unresolved');
    const stale = await w
      .resolve(token, inst.id, {
        registrationId: r.id,
        revision: 1,
        status: 'resolved',
        executableSha256: sha('a'),
      })
      .expect(409);
    expect(stale.body.code).toBe('acp_resolution_stale');
    expect(
      AcpWorkerRegistrations.parse((await w.list(token, inst.id).expect(200)).body)
        .registrations[0]!.revision,
    ).toBe(2);
    await resolve(token, inst, repaired);
    const v = await view(pl.id, inst, r.id);
    expect(v.state).toBe('retestRequired');
    // The earlier attempt is kept as a receipt of revision 1; an attempt of revision 1 is stale.
    expect(v.attempts.map((a) => [a.id, a.revision])).toEqual([[first.id, 1]]);
    await attempt(r.id, 1, sha('a')).expect(412);
    const retest = AcpHandshakeAttempt.parse((await attempt(r.id, 2, sha('a')).expect(201)).body);
    expect(retest.invocationDigest).toBe(repaired.current.invocationDigest);
    expect((await view(pl.id, inst, r.id)).state).toBe('refused');
    // A repair reviewed against a stale revision changes nothing.
    const st = await alice
      .post(`${reg(r.id)}/revisions`, repairBody(1, { arguments: [] }), h)
      .expect(412);
    expect(st.body.code).toBe('precondition_failed');
  });

  it('marks a rotated secret and a replaced executable, and repair re-pins the secret', async () => {
    const pl = await pool('drift');
    const { inst, token } = await online(pl.token);
    await alice.put(`/v1/companies/${p.company}/secrets/DRIFT_KEY`, { value: 'v1' }, h).expect(201);
    const r = await register(pl.id, inst, {
      credentialReferences: [{ env: 'ACME_API_KEY', secret: 'DRIFT_KEY' }],
    });
    await resolve(token, inst, r);
    await attempt(r.id, 1, sha('a')).expect(201);
    // Another executable at the path: drifted, and the earlier review no longer applies.
    await resolve(token, inst, r, sha('b'));
    expect((await view(pl.id, inst, r.id)).state).toBe('drifted');
    await attempt(r.id, 1, sha('a')).expect(412);
    await resolve(token, inst, r, sha('a'));
    // A rotated secret: the pinned version is no longer current.
    await alice
      .put(
        `/v1/companies/${p.company}/secrets/DRIFT_KEY`,
        { value: 'v2' },
        { ...h, 'If-Match': '"1"' },
      )
      .expect(200);
    const v = await view(pl.id, inst, r.id);
    expect(v.checks.find((c) => c.check === 'credentialReferencesCurrent')?.met).toBe(false);
    const a = AcpHandshakeAttempt.parse((await attempt(r.id, 1, sha('a')).expect(201)).body);
    expect(a.code).toBe('credentials_changed');
    const repaired = AcpRegistration.parse(
      (
        await alice
          .post(
            `${reg(r.id)}/revisions`,
            repairBody(1, { credentialReferences: [{ env: 'ACME_API_KEY', secret: 'DRIFT_KEY' }] }),
            h,
          )
          .expect(201)
      ).body,
    );
    expect(repaired.current.credentialReferences[0]!.version).toBe(2);
    expect(repaired.repairChanges).toEqual([
      {
        field: 'credentialReferences',
        from: 'ACME_API_KEY=vault:DRIFT_KEY (v1)',
        to: 'ACME_API_KEY=vault:DRIFT_KEY (v2)',
      },
    ]);
  });

  it('distinguishes handshake outcomes from a passed task, and fences launch per mode', async () => {
    const pl = await pool('modes');
    const { inst, token } = await online(pl.token);
    const r = await register(pl.id, inst);
    await resolve(token, inst, r);
    for (const outcome of ['authenticationRequired', 'incompatible', 'timedOut'] as const) {
      await arrangeAttempt(db.su, {
        registration: r.id,
        requestedBy: ids.alice!,
        sha: sha('a'),
        outcome,
      });
      const s = (await view(pl.id, inst, r.id)).state;
      expect(s).toBe(outcome === 'timedOut' ? 'failed' : outcome);
    }
    const hs = await arrangeAttempt(db.su, {
      registration: r.id,
      requestedBy: ids.alice!,
      sha: sha('a'),
      outcome: 'handshaken',
      modes: [
        { id: 'ask', name: 'Ask' },
        { id: 'yolo', name: 'Full auto' },
      ],
    });
    let v = await view(pl.id, inst, r.id);
    // A successful handshake certifies no mode.
    expect(v.state).toBe('handshaken');
    expect(v.modes.map((x) => [x.mode, x.advertised, x.certified, x.eligibleNow])).toEqual([
      ['ask', true, false, false],
      ['yolo', true, false, false],
    ]);
    // A mode the handshake did not advertise cannot be certified.
    await expect(
      arrangeModeCertification(db.su, { attempt: hs, mode: 'plan', autonomy: 'supervised' }),
    ).rejects.toThrow(/advertised/);
    const cert = await arrangeModeCertification(db.su, {
      attempt: hs,
      mode: 'yolo',
      autonomy: 'fullAuto',
    });
    v = await view(pl.id, inst, r.id);
    expect(v.state).toBe('certified');
    expect(v.modes.find((x) => x.mode === 'yolo')).toMatchObject({
      certified: true,
      autonomy: 'fullAuto',
      eligibleNow: false,
    });
    // Live launch stays disabled: full-auto is still not offered.
    expect(v.fullAuto.offered).toBe(false);
    expect(v.certifications[0]).toMatchObject({ id: cert, current: true });
    const inv = r.current.invocationDigest;
    expect(await fence(cert, 1, inv)).toBeNull();
    // A stale mode selection (another revision or invocation) is refused at launch.
    expect(await fence(cert, 2, inv)).toBe('stale_selection');
    expect(await fence(cert, 1, sha('f'))).toBe('stale_selection');
    // A changed binary loses eligibility immediately.
    await resolve(token, inst, r, sha('b'));
    expect(await fence(cert, 1, inv)).toBe('drifted');
    expect((await view(pl.id, inst, r.id)).certifications[0]!.current).toBe(false);
    await w
      .resolve(token, inst.id, {
        registrationId: r.id,
        revision: 1,
        status: 'missing',
        executableSha256: null,
      })
      .expect(200);
    expect(await fence(cert, 1, inv)).toBe('missing_executable');
    await resolve(token, inst, r, sha('a'));
    expect(await fence(cert, 1, inv)).toBeNull();
    // An unavailable runtime refuses without launch.
    await q(
      `UPDATE worker_installations SET last_seen_at = now() - interval '10 minutes' WHERE id = $1`,
      [inst.id],
    );
    expect(await fence(cert, 1, inv)).toBe('offline');
    await m.heartbeat(token).expect(200);
    // A changed invocation (repair) loses eligibility immediately; the certification is kept.
    await alice
      .post(`${reg(r.id)}/revisions`, repairBody(1, { arguments: ['--acp'] }), h)
      .expect(201);
    expect(await fence(cert, 1, inv)).toBe('repaired');
    v = await view(pl.id, inst, r.id);
    expect(v.certifications[0]).toMatchObject({ id: cert, revision: 1, current: false });
    expect(v.modes).toEqual([]);
    // No login role pins a run to it.
    expect(await q('SELECT 1 FROM run_acp_modes')).toHaveLength(0);
  });

  it('revokes once, terminally, and nothing records against it afterwards', async () => {
    const pl = await pool('revoke');
    const { inst, token } = await online(pl.token);
    const r = await register(pl.id, inst);
    await resolve(token, inst, r);
    const hs = await arrangeAttempt(db.su, {
      registration: r.id,
      requestedBy: ids.alice!,
      sha: sha('a'),
      outcome: 'handshaken',
      modes: [{ id: 'ask', name: 'Ask' }],
    });
    const cert = await arrangeModeCertification(db.su, {
      attempt: hs,
      mode: 'ask',
      autonomy: 'supervised',
    });
    // Revocation racing a handshake attempt: the attempt either lands before it or is refused.
    const [rv, at] = await Promise.all([
      alice.post(`${reg(r.id)}/revocation`, { reason: 'Replaced by another agent' }, h),
      attempt(r.id, 1, sha('a')),
    ]);
    expect(rv.status).toBe(200);
    expect([201, 409]).toContain(at.status);
    const revocation = AcpRegistrationRevocation.parse(rv.body);
    expect(revocation).toMatchObject({ registrationId: r.id, revision: 1, outcome: 'recorded' });
    const late = await q<{ n: string }>(
      `SELECT count(*) AS n FROM acp_handshake_attempts a JOIN acp_registration_revocations x
         ON x.registration_id = a.registration_id WHERE a.registration_id = $1 AND a.created_at > x.revoked_at`,
      [r.id],
    );
    expect(Number(late[0]!.n)).toBe(0);
    const again = AcpRegistrationRevocation.parse(
      (await alice.post(`${reg(r.id)}/revocation`, { reason: 'Again' }, h).expect(200)).body,
    );
    expect(again).toMatchObject({ outcome: 'alreadyRevoked', reason: 'Replaced by another agent' });
    expect((await attempt(r.id, 1, sha('a')).expect(409)).body.code).toBe(
      'acp_registration_revoked',
    );
    expect(
      (await alice.post(`${reg(r.id)}/revisions`, repairBody(1, { arguments: [] }), h).expect(409))
        .body.code,
    ).toBe('acp_registration_revoked');
    expect(
      AcpWorkerRegistrations.parse((await w.list(token, inst.id).expect(200)).body).registrations,
    ).toEqual([]);
    expect(
      (
        await w
          .resolve(token, inst.id, {
            registrationId: r.id,
            revision: 1,
            status: 'resolved',
            executableSha256: sha('a'),
          })
          .expect(409)
      ).body.code,
    ).toBe('acp_resolution_stale');
    expect(await fence(cert, 1, r.current.invocationDigest)).toBe('revoked');
    const v = await view(pl.id, inst, r.id);
    expect(v).toMatchObject({ state: 'revoked', canHandshake: false });
    expect(v.revocation).toMatchObject({ revision: 1, reason: 'Replaced by another agent' });
    expect(v.certifications[0]).toMatchObject({ id: cert, current: false });
  });
});
