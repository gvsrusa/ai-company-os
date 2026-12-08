import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CliInventoryReceipt,
  InstallationCliInventory,
  InvitationCreated,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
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

/**
 * Cowork 11 / ADR-0220: an enrolled installation reports the CLI agents its host has, and
 * owners/admins read the inventory with the states the server derives from the current pool and
 * installation: never probed, detected, confirmed missing, probe failed, stale, offline and
 * revoked; the last successful observation survives failed refreshes, expiry and revocation, and
 * a replaced executable is visible. Detection never certifies, never makes a backend eligible and
 * never creates work. Real PostgreSQL with RLS, Keycloak tokens and the HTTPS pool endpoints.
 */
let db: TestDatabase;
let api: RustTestApi;
let m: ReturnType<typeof machines>;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;

async function pool(name: string) {
  const issued = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name }, h).expect(201)).body,
  );
  return { id: issued.id, token: issued.token ?? '' };
}
/** An enrolled, online installation and its credential. */
async function online(poolToken: string) {
  const inst = await m.install(poolToken);
  const token = await m.credential(inst);
  await m.heartbeat(token).expect(200);
  return { inst, token };
}
const inventory = async (poolId: string, inst: Machine | string, who = alice) =>
  InstallationCliInventory.parse(
    (
      await who
        .get(
          `/v1/worker-pools/${poolId}/installations/${typeof inst === 'string' ? inst : inst.id}/cli-inventory`,
          h,
        )
        .expect(200)
    ).body,
  );
const backend = (inv: InstallationCliInventory, probe: string) =>
  inv.backends.find((b) => b.probe === probe)!;
async function send(token: string, inst: Machine, body: object, status = 200) {
  const r = await m.report(token, inst.id, body);
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r;
}
const rows = async (inst: Machine) =>
  Number(
    (
      await q<{ n: string }>(
        'SELECT count(*) AS n FROM installation_cli_reports WHERE installation_id = $1',
        [inst.id],
      )
    )[0]!.n,
  );
/** Moves every report of an installation into the past (they expire), bypassing immutability. */
async function age(inst: Machine, interval: string) {
  await db.su.query('BEGIN');
  await db.su.query('SET LOCAL session_replication_role = replica');
  await db.su.query(
    `UPDATE installation_cli_reports
        SET observed_at = observed_at - $2::interval, received_at = received_at - $2::interval,
            expires_at = expires_at - $2::interval
      WHERE installation_id = $1`,
    [inst.id, interval],
  );
  await db.su.query('COMMIT');
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { env: POOL_ENV });
  m = machines(api);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  tenant = await createTenant(alice, 'cli-inventory');
  h = { 'X-Tenant-Id': tenant };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('CLI inventory of an enrolled installation (ADR-0220)', () => {
  it('lists every catalog entry as never probed before the first report', async () => {
    const pl = await pool('never');
    const { inst } = await online(pl.token);
    const inv = await inventory(pl.id, inst);
    expect(inv.latestReport).toBeNull();
    expect(inv.online).toBe(true);
    expect(inv.backends.map((b) => [b.probe, b.name])).toEqual([
      ['claude_code', 'Claude Code'],
      ['codex', 'Codex'],
      ['gemini_cli', 'Gemini CLI'],
      ['hermes', 'Hermes'],
      ['openclaw', 'OpenClaw'],
    ]);
    for (const b of inv.backends) {
      expect(b).toMatchObject({
        state: 'neverProbed',
        latest: null,
        lastDetected: null,
        executableReplaced: false,
        compatibleRunner: null,
        certified: false,
        eligibleNow: false,
      });
    }
  });

  it('records a report, derives states, and never certifies, enables or starts anything', async () => {
    const pl = await pool('derive');
    const { inst, token } = await online(pl.token);
    const count = async () =>
      (
        await q<{ jobs: string; runs: string; agents: string }>(
          `SELECT (SELECT count(*) FROM pool_jobs) AS jobs, (SELECT count(*) FROM agent_runs) AS runs,
                  (SELECT count(*) FROM agents) AS agents`,
        )
      )[0];
    const before = await count();
    const body = inventoryReport();
    const receipt = CliInventoryReceipt.parse((await send(token, inst, body)).body);
    expect(receipt).toMatchObject({
      reportId: body.reportId,
      sequence: body.sequence,
      outcome: 'recorded',
    });
    // The server stamps receipt and bounds expiry from it.
    expect(Date.parse(receipt.expiresAt) - Date.parse(receipt.receivedAt)).toBe(1_800_000);
    expect(Math.abs(Date.parse(receipt.receivedAt) - Date.now())).toBeLessThan(60_000);

    const inv = await inventory(pl.id, inst);
    expect(inv.latestReport).toMatchObject({
      reportId: body.reportId,
      sequence: body.sequence,
      fresh: true,
      receivedAt: receipt.receivedAt,
    });
    expect(backend(inv, 'codex')).toMatchObject({
      state: 'detected',
      latest: { status: 'detected', version: '0.172.0', executableSha256: sha('a') },
      lastDetected: { version: '0.172.0', reportId: body.reportId },
      certified: false,
      eligibleNow: false,
      compatibleRunner: null,
    });
    expect(backend(inv, 'claude_code').state).toBe('missing');
    expect(backend(inv, 'gemini_cli')).toMatchObject({
      state: 'failed',
      latest: { failure: 'unrecognizedOutput', version: null },
      lastDetected: null,
    });
    expect(backend(inv, 'hermes').state).toBe('unsupportedProbe');
    expect(inv.backends.every((b) => !b.eligibleNow && !b.certified)).toBe(true);
    // Detection created no job, run or employee.
    expect(await count()).toEqual(before);
  });

  it('replays a duplicate, refuses a conflicting or out-of-order report, and keeps one row each', async () => {
    const pl = await pool('order');
    const { inst, token } = await online(pl.token);
    const first = inventoryReport();
    await send(token, inst, first);
    const again = CliInventoryReceipt.parse((await send(token, inst, first)).body);
    expect(again.outcome).toBe('duplicate');
    // The same report ID with other content.
    const conflict = await send(
      token,
      inst,
      { ...first, observations: inventoryReport({ codex: { version: '9.9.9' } }).observations },
      409,
    );
    expect(conflict.body.code).toBe('cli_inventory_report_conflict');
    expect((await send(token, inst, { ...first, expiresInSeconds: 3600 }, 409)).body.code).toBe(
      'cli_inventory_report_conflict',
    );
    // A new report ID at an earlier or the same sequence.
    for (const seq of [first.sequence - 1, first.sequence]) {
      const r = await send(token, inst, inventoryReport({}, { sequence: seq }), 409);
      expect(r.body.code).toBe('cli_inventory_out_of_order');
    }
    expect(await rows(inst)).toBe(1);
    const later = inventoryReport();
    await send(token, inst, later);
    expect((await inventory(pl.id, inst)).latestReport?.reportId).toBe(later.reportId);
    expect(await rows(inst)).toBe(2);
  });

  it('keeps the last successful observation across a failed refresh and shows a replaced executable', async () => {
    const pl = await pool('history');
    const { inst, token } = await online(pl.token);
    const ok = inventoryReport();
    await send(token, inst, ok);
    await send(
      token,
      inst,
      inventoryReport({ codex: { status: 'timedOut', version: null, failure: null } }),
    );
    let codex = backend(await inventory(pl.id, inst), 'codex');
    expect(codex).toMatchObject({
      state: 'timedOut',
      latest: { status: 'timedOut', version: null },
      lastDetected: { reportId: ok.reportId, version: '0.172.0' },
      executableReplaced: false,
    });
    await send(
      token,
      inst,
      inventoryReport({ codex: { status: 'failed', version: null, failure: 'nonZeroExit' } }),
    );
    expect(backend(await inventory(pl.id, inst), 'codex').lastDetected?.reportId).toBe(ok.reportId);
    // The same version again from another executable: detected, and marked replaced.
    const swapped = inventoryReport({ codex: { executableSha256: sha('b') } });
    await send(token, inst, swapped);
    codex = backend(await inventory(pl.id, inst), 'codex');
    expect(codex).toMatchObject({
      state: 'detected',
      executableReplaced: true,
      lastDetected: { reportId: swapped.reportId, executableSha256: sha('b') },
    });
    await send(token, inst, inventoryReport({ codex: { executableSha256: sha('b') } }));
    expect(backend(await inventory(pl.id, inst), 'codex').executableReplaced).toBe(false);
  });

  it('keeps at most 20 reports, plus the two latest detections of each probe', async () => {
    const pl = await pool('prune');
    const { inst, token } = await online(pl.token);
    const early = inventoryReport({
      claude_code: { status: 'detected', version: '1.0.0', executableSha256: sha('d') },
    });
    await send(token, inst, early);
    for (let i = 0; i < 24; i += 1) await send(token, inst, inventoryReport());
    expect(await rows(inst)).toBe(21);
    const claude = backend(await inventory(pl.id, inst), 'claude_code');
    expect(claude).toMatchObject({
      state: 'missing',
      lastDetected: { reportId: early.reportId, version: '1.0.0' },
    });
  });

  it('expires, goes offline and is revoked while keeping the historical observation; a fresh report refreshes', async () => {
    const pl = await pool('lifecycle');
    const { inst, token } = await online(pl.token);
    const first = inventoryReport();
    await send(token, inst, first);
    // Expired: the observation stays, current availability goes.
    await age(inst, '2 hours');
    let inv = await inventory(pl.id, inst);
    expect(inv.latestReport?.fresh).toBe(false);
    expect(backend(inv, 'codex')).toMatchObject({
      state: 'stale',
      eligibleNow: false,
      lastDetected: { reportId: first.reportId },
    });
    expect(backend(inv, 'claude_code').state).toBe('stale');
    // The next report refreshes it.
    const second = inventoryReport();
    await send(token, inst, second);
    inv = await inventory(pl.id, inst);
    expect(backend(inv, 'codex')).toMatchObject({
      state: 'detected',
      lastDetected: { reportId: second.reportId },
    });
    // Offline: no heartbeat for more than two minutes.
    await q(
      `UPDATE worker_installations SET last_seen_at = now() - interval '10 minutes' WHERE id = $1`,
      [inst.id],
    );
    inv = await inventory(pl.id, inst);
    expect(inv.online).toBe(false);
    expect(backend(inv, 'codex').state).toBe('offline');
    await m.heartbeat(token).expect(200);
    expect(backend(await inventory(pl.id, inst), 'codex').state).toBe('detected');
    // Revoked: history kept, no current detection, and its credential reports nothing more.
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
    inv = await inventory(pl.id, inst);
    expect(inv.installationStatus).toBe('revoked');
    expect(inv.backends.every((b) => b.state === 'revoked' && !b.eligibleNow)).toBe(true);
    expect(backend(inv, 'codex').lastDetected?.reportId).toBe(second.reportId);
    expect((await m.report(token, inst.id, inventoryReport())).status).toBe(401);
    expect(await rows(inst)).toBe(2);
  });

  it('refuses forged or out-of-bounds envelopes and any claim of certification', async () => {
    const pl = await pool('bounds');
    const { inst, token } = await online(pl.token);
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const r = await send(token, inst, inventoryReport({}, { observedAt: future }), 400);
    expect(JSON.stringify(r.body)).toContain('observedAt');
    const old = new Date(Date.now() - 3_600_000).toISOString();
    await send(token, inst, inventoryReport({}, { observedAt: old }), 400);
    const valid = inventoryReport();
    for (const body of [
      { ...valid, expiresInSeconds: 86_400 },
      { ...valid, certified: true },
      { ...valid, observations: [{ ...valid.observations[1], eligible: true }] },
      { ...valid, observations: [{ ...valid.observations[1], version: '/usr/local/bin/codex' }] },
      { ...valid, observations: [{ ...valid.observations[1], version: 'codex-cli 0.172.0' }] },
      { ...valid, observations: [{ ...valid.observations[0], probe: 'aider' }] },
      { ...valid, observations: [] },
      { ...valid, sequence: 0 },
      { ...valid, poolId: pl.id },
    ]) {
      await send(token, inst, body, 400);
    }
    expect(await rows(inst)).toBe(0);
  });

  it('is an owner/admin view: a member cannot read it', async () => {
    const pl = await pool('member');
    const { inst } = await online(pl.token);
    await dave
      .get(`/v1/worker-pools/${pl.id}/installations/${inst.id}/cli-inventory`, h)
      .expect(403);
    // The installation list members read does not carry the inventory either.
    const list = await dave.get(`/v1/worker-pools/${pl.id}/installations`, h).expect(200);
    expect(JSON.stringify(list.body)).not.toContain('cliInventory');
  });
});
