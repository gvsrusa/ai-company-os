import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  HarnessAttempt,
  HarnessTupleRevocation,
  InstallationCliInventory,
  InstallationHarnessCertification,
  InvitationCreated,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import {
  POOL_ENV,
  inventoryReport,
  machines,
  sha,
  type Machine,
} from '../support/cli-inventory.js';
import { arrangeCertifiedTuple } from '../support/harness-certification.js';

/**
 * Cowork 12 / ADR-0229: certification of the mediated Codex CLI harness on an enrolled private
 * installation. The read derives each backend's tuple state (not detected, detected, offline,
 * unsupported, certified, drifted, revoked) and the prerequisite checks, labelled by who observed
 * them; an attempt for the reviewed detection is recorded as refused (live execution waits for
 * the 2a/2b proofs) and starts nothing; a certified tuple (arranged as the migration owner, since
 * no login role can certify one yet) drifts when another binary is detected, is revoked once, and
 * the launch fence refuses new runs on it. Real PostgreSQL with RLS, Keycloak tokens, HTTPS pool
 * endpoints. No harness binary is executed.
 */
let db: TestDatabase;
let api: RustTestApi;
let m: ReturnType<typeof machines>;
let alice: ApiClient; // owner
let dave: ApiClient; // member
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
  `/v1/worker-pools/${poolId}/installations/${inst.id}/harness-certification`;
const view = async (poolId: string, inst: Machine) =>
  InstallationHarnessCertification.parse((await alice.get(base(poolId, inst), h).expect(200)).body);
const codex = (v: { backends: { probe: string }[] }) =>
  v.backends.find(
    (b) => b.probe === 'codex',
  )! as InstallationHarnessCertification['backends'][number];
const attemptBody = (o: Record<string, unknown> = {}) => ({
  probe: 'codex',
  mode: 'readOnly',
  binaryVersion: '0.172.0',
  executableSha256: sha('a'),
  ...o,
});
const counts = async () =>
  (
    await q<{ jobs: string; runs: string; tuples: string }>(
      `SELECT (SELECT count(*) FROM pool_jobs) AS jobs, (SELECT count(*) FROM agent_runs) AS runs,
              (SELECT count(*) FROM harness_certified_tuples) AS tuples`,
    )
  )[0];
/** The launch fence's answer for a tuple, as an active member's API transaction would see it. */
async function fence(tupleId: string, user = ids.dave!) {
  const c = new pg.Client({ connectionString: pgUrl('app_runtime', db.name) });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      "SELECT set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true)",
      [user, tenant],
    );
    const r = await c.query<{ reason: string | null }>(
      'SELECT public.harness_tuple_fence($1) AS reason',
      [tupleId],
    );
    return r.rows[0]!.reason;
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    await c.end();
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { env: POOL_ENV });
  m = machines(api);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  tenant = await createTenant(alice, 'harness-cert');
  h = { 'X-Tenant-Id': tenant };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('mediated harness certification (ADR-0229)', () => {
  it('shows every backend, with only Codex adapted and live execution disabled', async () => {
    const pl = await pool('fresh');
    const { inst, token } = await online(pl.token);
    let v = await view(pl.id, inst);
    expect(v.liveExecution.enabled).toBe(false);
    expect(v.backends.map((b) => [b.probe, b.state])).toEqual([
      ['claude_code', 'notDetected'],
      ['codex', 'notDetected'],
      ['gemini_cli', 'notDetected'],
      ['hermes', 'notDetected'],
      ['openclaw', 'notDetected'],
    ]);
    expect(codex(v).adapter).toMatchObject({
      id: 'codex_exec',
      protocolVersion: 'codex-exec-jsonl/1',
      transport: 'stdio',
      modes: ['readOnly'],
    });
    expect(v.backends.filter((b) => b.adapter !== null).map((b) => b.probe)).toEqual(['codex']);
    expect(codex(v).canAttempt).toBe(false);

    await m
      .report(
        token,
        inst.id,
        inventoryReport({
          claude_code: { status: 'detected', version: '2.0.1', executableSha256: sha('e') },
        }),
      )
      .expect(200);
    v = await view(pl.id, inst);
    const c = codex(v);
    expect(c.state).toBe('detected');
    expect(c.canAttempt).toBe(true);
    expect(c.detection).toMatchObject({
      version: '0.172.0',
      executableSha256: sha('a'),
      current: true,
    });
    expect(c.certifiedModes).toEqual([]);
    // Four checks the platform or host observed are met; the five 2a/2b proofs are not observed.
    expect(c.checks.map((k) => [k.check, k.met, k.observedBy])).toEqual([
      ['installationActive', true, 'platform'],
      ['installationOnline', true, 'platform'],
      ['binaryDetected', true, 'customerHost'],
      ['adapterSupportsVersion', true, 'platform'],
      ['isolatingRuntime', false, 'notObserved'],
      ['brokerModelEffects', false, 'notObserved'],
      ['brokerToolEffects', false, 'notObserved'],
      ['credentialCutoff', false, 'notObserved'],
      ['replacementDrain', false, 'notObserved'],
    ]);
    // A detected binary without an adapter is unsupported, never eligible.
    expect(v.backends.find((b) => b.probe === 'claude_code')).toMatchObject({
      state: 'unsupported',
      adapter: null,
      checks: [],
      canAttempt: false,
    });
  });

  it('records a refused attempt for the reviewed detection and starts nothing', async () => {
    const pl = await pool('attempt');
    const { inst, token } = await online(pl.token);
    await m.report(token, inst.id, inventoryReport()).expect(200);
    const before = await counts();
    const key = `harness-${crypto.randomUUID()}`;
    const r = await alice
      .post(`${base(pl.id, inst)}/attempts`, attemptBody(), { ...h, 'Idempotency-Key': key })
      .expect(201);
    const a = HarnessAttempt.parse(r.body);
    expect(a).toMatchObject({
      outcome: 'refused',
      code: 'runtime_unqualified',
      probe: 'codex',
      binaryVersion: '0.172.0',
      executableSha256: sha('a'),
      adapter: 'codex_exec',
      adapterVersion: '1.0.0',
      mode: 'readOnly',
      runtime: null,
      mcpConfigDigest: null,
      usage: { disposition: 'none' },
      exit: null,
      cleanup: null,
      runId: null,
      requestedBy: ids.alice,
    });
    expect(a.reason).toMatch(/^5 of 9 prerequisites unmet\./);
    expect(a.checks).toHaveLength(9);
    // A lost reply: the same key replays the same attempt; another body under it is refused.
    const again = await alice
      .post(`${base(pl.id, inst)}/attempts`, attemptBody(), { ...h, 'Idempotency-Key': key })
      .expect(201);
    expect(again.body.id).toBe(a.id);
    const reuse = await alice
      .post(`${base(pl.id, inst)}/attempts`, attemptBody({ binaryVersion: '0.172.1' }), {
        ...h,
        'Idempotency-Key': key,
      })
      .expect(422);
    expect(reuse.body.code).toBe('idempotency_key_reuse');
    // Concurrent requests with one key record one attempt.
    const k2 = `harness-${crypto.randomUUID()}`;
    const both = await Promise.all(
      [0, 1].map(() =>
        alice.post(`${base(pl.id, inst)}/attempts`, attemptBody(), { ...h, 'Idempotency-Key': k2 }),
      ),
    );
    expect(both.map((x) => x.status)).toEqual([201, 201]);
    expect(both[0]!.body.id).toBe(both[1]!.body.id);

    const v = await view(pl.id, inst);
    expect(codex(v).attempts.map((x) => x.id)).toContain(a.id);
    expect(codex(v).attempts).toHaveLength(2);
    // Nothing was dispatched, run or certified; the attempt and its audit event are recorded.
    expect(await counts()).toEqual(before);
    const audit = await q<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_events
        WHERE action = 'harness.certification.attempt' AND resource_id = $1`,
      [a.id],
    );
    expect(audit[0]!.n).toBe(1);
    // Attempts are immutable even for the owner.
    await expect(
      db.su.query(`UPDATE harness_certification_attempts SET outcome = 'passed' WHERE id = $1`, [
        a.id,
      ]),
    ).rejects.toThrow();
  });

  it('answers 412 and records nothing when the reviewed binary is not the current detection', async () => {
    const pl = await pool('stale');
    const { inst, token } = await online(pl.token);
    // Never reported.
    await alice.post(`${base(pl.id, inst)}/attempts`, attemptBody(), h).expect(412);
    await m.report(token, inst.id, inventoryReport()).expect(200);
    // Another digest or version than the one detected now.
    for (const body of [
      attemptBody({ executableSha256: sha('b') }),
      attemptBody({ binaryVersion: '0.171.0' }),
    ]) {
      const r = await alice.post(`${base(pl.id, inst)}/attempts`, body, h).expect(412);
      expect(r.body.code).toBe('precondition_failed');
    }
    // Offline: the detection is no longer current.
    await q(
      `UPDATE worker_installations SET last_seen_at = now() - interval '10 minutes' WHERE id = $1`,
      [inst.id],
    );
    expect(codex(await view(pl.id, inst)).state).toBe('offline');
    await alice.post(`${base(pl.id, inst)}/attempts`, attemptBody(), h).expect(412);
    const n = await q<{ n: number }>(
      'SELECT count(*)::int AS n FROM harness_certification_attempts WHERE installation_id = $1',
      [inst.id],
    );
    expect(n[0]!.n).toBe(0);
  });

  it('shows a certified tuple, its drift, and fences launches after drift, revocation and retirement', async () => {
    const pl = await pool('certified');
    const { inst, token } = await online(pl.token);
    await m.report(token, inst.id, inventoryReport()).expect(200);
    const { tupleId, attemptId } = await arrangeCertifiedTuple(db.su, {
      tenant,
      company: p.company,
      pool: pl.id,
      installation: inst.id,
      requestedBy: ids.alice!,
      version: '0.172.0',
      sha: sha('a'),
    });
    let c = codex(await view(pl.id, inst));
    expect(c.state).toBe('certified');
    expect(c.certifiedModes).toEqual(['readOnly']);
    expect(c.certifications[0]).toMatchObject({ id: tupleId, attemptId, revocation: null });
    expect(await fence(tupleId)).toBeNull();
    // ADR-0220's inventory now says certified, still not eligible while live execution is off.
    const inv = InstallationCliInventory.parse(
      (
        await alice
          .get(`/v1/worker-pools/${pl.id}/installations/${inst.id}/cli-inventory`, h)
          .expect(200)
      ).body,
    );
    expect(inv.backends.find((b) => b.probe === 'codex')).toMatchObject({
      certified: true,
      eligibleNow: false,
    });

    // The runtime the tuple was certified on is retired: no new launch on it.
    await q(
      `INSERT INTO runtime_retirements (kind, version, reason) VALUES ('container_runtime', 'runsc-test', 'test')`,
    );
    expect(await fence(tupleId)).toBe('runtime_retired');
    await q(
      `UPDATE runtime_retirements SET unretired_at = now(), unretired_by = 'test' WHERE version = 'runsc-test'`,
    );
    expect(await fence(tupleId)).toBeNull();

    // The binary is replaced: drifted, not certified, fenced.
    await m
      .report(token, inst.id, inventoryReport({ codex: { executableSha256: sha('b') } }))
      .expect(200);
    c = codex(await view(pl.id, inst));
    expect(c.state).toBe('drifted');
    expect(c.certifiedModes).toEqual([]);
    expect(await fence(tupleId)).toBe('drifted');
    const drifted = InstallationCliInventory.parse(
      (
        await alice
          .get(`/v1/worker-pools/${pl.id}/installations/${inst.id}/cli-inventory`, h)
          .expect(200)
      ).body,
    );
    expect(drifted.backends.find((b) => b.probe === 'codex')!.certified).toBe(false);
    // Back to the certified binary, then a missing one.
    await m.report(token, inst.id, inventoryReport()).expect(200);
    expect(await fence(tupleId)).toBeNull();
    await m
      .report(
        token,
        inst.id,
        inventoryReport({ codex: { status: 'missing', version: null, executableSha256: null } }),
      )
      .expect(200);
    expect(await fence(tupleId)).toBe('not_detected');
    await m.report(token, inst.id, inventoryReport()).expect(200);

    // Revocation is recorded once; a repeat returns the original.
    const rv = HarnessTupleRevocation.parse(
      (
        await alice
          .post(`/v1/harness-tuples/${tupleId}/revocation`, { reason: 'Rotating the host' }, h)
          .expect(200)
      ).body,
    );
    expect(rv).toMatchObject({ tupleId, outcome: 'recorded', revokedBy: ids.alice });
    const again = HarnessTupleRevocation.parse(
      (
        await alice
          .post(`/v1/harness-tuples/${tupleId}/revocation`, { reason: 'Another reason' }, h)
          .expect(200)
      ).body,
    );
    expect(again).toMatchObject({ outcome: 'alreadyRevoked', reason: 'Rotating the host' });
    expect(await fence(tupleId)).toBe('revoked');
    c = codex(await view(pl.id, inst));
    expect(c.state).toBe('revoked');
    expect(c.certifications[0]!.revocation).toMatchObject({ reason: 'Rotating the host' });
    // A run pinned to the revoked tuple is refused by the fence before anything else.
    await db.su.query('BEGIN');
    try {
      await db.su.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true)",
        [ids.alice, tenant],
      );
      await expect(
        db.su.query(
          `INSERT INTO run_harness_tuples (tenant_id, company_id, run_id, tuple_id)
           VALUES ($1, $2, gen_random_uuid(), $3)`,
          [tenant, p.company, tupleId],
        ),
      ).rejects.toThrow(/harness tuple not launchable: revoked/);
    } finally {
      await db.su.query('ROLLBACK');
    }
  });

  it('fences an offline installation, and a revoked installation or pool', async () => {
    const pl = await pool('fence');
    const { inst, token } = await online(pl.token);
    await m.report(token, inst.id, inventoryReport()).expect(200);
    const { tupleId } = await arrangeCertifiedTuple(db.su, {
      tenant,
      company: p.company,
      pool: pl.id,
      installation: inst.id,
      requestedBy: ids.alice!,
      version: '0.172.0',
      sha: sha('a'),
    });
    expect(await fence(tupleId)).toBeNull();
    // A current tuple passes the fence; only the missing run then fails (foreign key).
    await db.su.query('BEGIN');
    try {
      await db.su.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true)",
        [ids.alice, tenant],
      );
      await expect(
        db.su.query(
          `INSERT INTO run_harness_tuples (tenant_id, company_id, run_id, tuple_id)
           VALUES ($1, $2, gen_random_uuid(), $3)`,
          [tenant, p.company, tupleId],
        ),
      ).rejects.toMatchObject({ code: '23503' });
    } finally {
      await db.su.query('ROLLBACK');
    }
    await q(
      `UPDATE worker_installations SET last_seen_at = now() - interval '10 minutes' WHERE id = $1`,
      [inst.id],
    );
    expect(await fence(tupleId)).toBe('offline');
    await alice
      .post(
        `/v1/worker-pools/${pl.id}/installations/${inst.id}/revoke`,
        {},
        {
          ...h,
          'If-Match': '"1"',
        },
      )
      .expect(200);
    expect(await fence(tupleId)).toBe('installation_revoked');
    expect(codex(await view(pl.id, inst)).state).toBe('revoked');
    await alice.post(`/v1/worker-pools/${pl.id}/revoke`, {}, h).expect(200);
    expect(await fence(tupleId)).toBe('pool_revoked');
  });
});
