import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InstallationCliInventory,
  InvitationCreated,
  MemberList,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { POOL_ENV, inventoryReport, machines, type Machine } from '../support/cli-inventory.js';

/**
 * Cowork 11 / ADR-0220 — who may report and read an installation's CLI inventory. A report is
 * accepted only from the live credential of that exact installation (never a sibling's, the
 * shared pool token, an expired, revoked or replaced identity); tenant, company and pool come
 * from the credential. Only owners and admins read it; auditors, members, suspended members and
 * other tenants cannot, and mismatched pool/installation IDs are not found. The database refuses
 * direct writes and non-operator reads. Real PostgreSQL (RLS) and Keycloak tokens.
 */
let db: TestDatabase;
let api: RustTestApi;
let m: ReturnType<typeof machines>;
let alice: ApiClient; // owner
let dave: ApiClient; // admin, suspended and reinstated below
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const path = (poolId: string, inst: string) =>
  `/v1/worker-pools/${poolId}/installations/${inst}/cli-inventory`;
const rows = async (inst: Machine) =>
  Number(
    (
      await q<{ n: string }>(
        'SELECT count(*) AS n FROM installation_cli_reports WHERE installation_id = $1',
        [inst.id],
      )
    )[0]!.n,
  );
async function pool(name: string, who = alice, headers = h, company = p.company) {
  const issued = WorkerPoolIssued.parse(
    (await who.post(`/v1/companies/${company}/worker-pools`, { name }, headers).expect(201)).body,
  );
  return { id: issued.id, token: issued.token ?? '' };
}
async function online(poolToken: string) {
  const inst = await m.install(poolToken);
  const token = await m.credential(inst);
  await m.heartbeat(token).expect(200);
  return { inst, token };
}
async function memberVersion(userId: string) {
  return MemberList.parse(
    (await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
  ).items.find((x) => x.userId === userId)!.version;
}
/** A transaction as one login role with the given session settings, always rolled back. */
async function as<T>(
  role: 'aicos_worker' | 'app_runtime',
  ctx: Record<string, string>,
  fn: (c: pg.Client) => Promise<T>,
): Promise<T> {
  const c = new pg.Client({ connectionString: pgUrl(role, db.name) });
  await c.connect();
  try {
    await c.query('BEGIN');
    for (const [k, v] of Object.entries(ctx))
      await c.query('SELECT set_config($1, $2, true)', [k, v]);
    return await fn(c);
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    await c.end();
  }
}
const code = async (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { env: POOL_ENV });
  m = machines(api);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'cli-inventory-sec');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'cli-inventory-other') };
  for (const [who, role] of [
    [dave, 'admin'],
    [carol, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id;
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);
}, 120_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('reporting CLI inventory (ADR-0220)', () => {
  it('accepts only the exact installation’s live credential', async () => {
    const pl = await pool('report');
    const a = await online(pl.token);
    const b = await online(pl.token);
    // No credential, a malformed one, an unknown one.
    expect((await m.report(null, a.inst.id, inventoryReport())).status).toBe(401);
    expect((await m.report('nope', a.inst.id, inventoryReport())).status).toBe(401);
    expect(
      (await m.report('aicos_inst_' + 'x'.repeat(43), a.inst.id, inventoryReport())).status,
    ).toBe(401);
    // A same-pool sibling's credential cannot report for A, and records nothing for itself.
    const sibling = await m.report(b.token, a.inst.id, inventoryReport());
    expect(sibling.status).toBe(409);
    expect(sibling.body.code).toBe('installation_mismatch');
    // The shared pool token reports for no installation.
    const shared = await m.report(pl.token, a.inst.id, inventoryReport());
    expect(shared.status).toBe(409);
    expect(shared.body.code).toBe('installation_mismatch');
    // A body naming another pool/tenant is refused; the credential decides.
    expect(
      (await m.report(a.token, a.inst.id, { ...inventoryReport(), tenantId: bh['X-Tenant-Id'] }))
        .status,
    ).toBe(400);
    expect(await rows(a.inst)).toBe(0);
    expect(await rows(b.inst)).toBe(0);
    // A's own credential works, and the row is attributed from the credential.
    await m.report(a.token, a.inst.id, inventoryReport()).expect(200);
    const [row] = await q<{ tenant_id: string; company_id: string; pool_id: string }>(
      'SELECT tenant_id, company_id, pool_id FROM installation_cli_reports WHERE installation_id = $1',
      [a.inst.id],
    );
    expect(row).toEqual({ tenant_id: tenant, company_id: p.company, pool_id: pl.id });
    // An expired credential no longer reports.
    await q(
      `UPDATE worker_installation_credentials
          SET expires_at = now() - interval '1 second', issued_at = now() - interval '1 hour'
        WHERE installation_id = $1`,
      [b.inst.id],
    );
    expect((await m.report(b.token, b.inst.id, inventoryReport())).status).toBe(401);
  });

  it('refuses a report racing the installation’s revocation, and every report after it', async () => {
    const pl = await pool('race');
    const { inst, token } = await online(pl.token);
    const owner = new pg.Client({ connectionString: db.superUrl });
    await owner.connect();
    try {
      await owner.query('BEGIN');
      await owner.query(
        `UPDATE worker_installations SET status = 'revoked', version = version + 1,
                revoked_at = now(), revoked_by = $2 WHERE id = $1`,
        [inst.id, ids.alice],
      );
      // The report waits for the revocation's row lock, then finds no live installation.
      const pending = m.report(token, inst.id, inventoryReport()).then((r) => r.status);
      await new Promise((r) => setTimeout(r, 300));
      await owner.query('COMMIT');
      expect(await pending).toBe(401);
    } finally {
      await owner.end();
    }
    expect(await rows(inst)).toBe(0);
  });

  it('does not let a replaced identity inherit or write the old installation’s inventory', async () => {
    const pl = await pool('replaced');
    const old = await online(pl.token);
    await m.report(old.token, old.inst.id, inventoryReport()).expect(200);
    await alice
      .post(
        `/v1/worker-pools/${pl.id}/installations/${old.inst.id}/revoke`,
        {},
        {
          ...h,
          'If-Match': '"1"',
        },
      )
      .expect(200);
    // The same machine comes back under a new key: a new installation with no inventory.
    const next = await online(pl.token);
    const inv = InstallationCliInventory.parse(
      (await alice.get(path(pl.id, next.inst.id), h).expect(200)).body,
    );
    expect(inv.latestReport).toBeNull();
    expect(inv.backends.every((b) => b.state === 'neverProbed')).toBe(true);
    // Neither credential writes the other's inventory; the old one writes nothing at all.
    expect((await m.report(old.token, old.inst.id, inventoryReport())).status).toBe(401);
    expect((await m.report(next.token, old.inst.id, inventoryReport())).body.code).toBe(
      'installation_mismatch',
    );
    expect(await rows(old.inst)).toBe(1);
    // A revoked pool reports nothing more.
    await alice.post(`/v1/worker-pools/${pl.id}/revoke`, {}, h).expect(200);
    expect((await m.report(next.token, next.inst.id, inventoryReport())).status).toBe(401);
    const after = InstallationCliInventory.parse(
      (await alice.get(path(pl.id, old.inst.id), h).expect(200)).body,
    );
    expect(after.poolStatus).toBe('revoked');
    expect(after.backends.every((b) => b.state === 'revoked')).toBe(true);
    expect(after.backends.find((b) => b.probe === 'codex')!.lastDetected).not.toBeNull();
  });
});

describe('reading CLI inventory (ADR-0220)', () => {
  it('is for owners and admins of the tenant only', async () => {
    const pl = await pool('read');
    const { inst, token } = await online(pl.token);
    await m.report(token, inst.id, inventoryReport()).expect(200);
    await alice.get(path(pl.id, inst.id), h).expect(200);
    await dave.get(path(pl.id, inst.id), h).expect(200);
    await carol.get(path(pl.id, inst.id), h).expect(403);
    await api.anon.get(path(pl.id, inst.id), h).expect(401);
    // Another tenant's owner: not a member here, and the IDs are not found from their tenant.
    await bob.get(path(pl.id, inst.id), h).expect(404);
    await bob.get(path(pl.id, inst.id), bh).expect(404);
    // A suspended admin reads nothing; reinstated, they read it again.
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/suspension`,
        { reason: 'Away for a while' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    await dave.get(path(pl.id, inst.id), h).expect(404);
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.dave}/reinstatement`,
        { reason: 'Back on the team', confirmRole: 'admin' },
        { 'If-Match': `"${await memberVersion(ids.dave!)}"` },
      )
      .expect(200);
    await dave.get(path(pl.id, inst.id), h).expect(200);
  });

  it('does not find an installation under another pool, company or tenant', async () => {
    const a = await pool('mismatch-a');
    const b = await pool('mismatch-b');
    const ai = await online(a.token);
    await m.report(ai.token, ai.inst.id, inventoryReport()).expect(200);
    // Right installation, wrong pool (same company); unknown IDs; malformed IDs.
    await alice.get(path(b.id, ai.inst.id), h).expect(404);
    await alice.get(path(a.id, '00000000-0000-4000-8000-000000000000'), h).expect(404);
    await alice.get(path(a.id, 'not-a-uuid'), h).expect(400);
    // Another company of the same tenant has its own pools; its pool does not hold A's installation.
    const other = (
      await alice
        .post(`/v1/tenants/${tenant}/companies`, { slug: 'globex', name: 'Globex' })
        .expect(201)
    ).body.id as string;
    const c = await pool('mismatch-c', alice, h, other);
    await alice.get(path(c.id, ai.inst.id), h).expect(404);
    // Another tenant's installation is not found from this tenant, nor this one from theirs.
    const bp = await pool(
      'foreign',
      bob,
      bh,
      (await seedPortfolio(bob, bh['X-Tenant-Id']!)).company,
    );
    const bi = await online(bp.token);
    await m.report(bi.token, bi.inst.id, inventoryReport()).expect(200);
    await alice.get(path(bp.id, bi.inst.id), h).expect(404);
    await bob.get(path(a.id, ai.inst.id), bh).expect(404);
    await bob.get(path(bp.id, bi.inst.id), bh).expect(200);
  });

  it('refuses direct writes and non-operator reads in the database', async () => {
    const pl = await pool('rls');
    const { inst, token } = await online(pl.token);
    await m.report(token, inst.id, inventoryReport()).expect(200);
    const ctx = (user: string) => ({ 'app.user_id': user, 'app.tenant_id': tenant });
    // The owner sees the row; an auditor (or a non-member) sees none.
    const seen = (c: pg.Client) =>
      c
        .query(
          'SELECT count(*)::int AS n FROM installation_cli_reports WHERE installation_id = $1',
          [inst.id],
        )
        .then((r) => r.rows[0].n);
    expect(await as('app_runtime', ctx(ids.alice!), seen)).toBe(1);
    const carolId = (await carol.get('/v1/me').expect(200)).body.id as string;
    expect(await as('app_runtime', ctx(carolId), seen)).toBe(0);
    const bobId = (await bob.get('/v1/me').expect(200)).body.id as string;
    expect(await as('app_runtime', ctx(bobId), seen)).toBe(0);
    // No direct INSERT, UPDATE or DELETE for the API or the worker role.
    const insert = `INSERT INTO installation_cli_reports
      (tenant_id, company_id, pool_id, installation_id, report_id, sequence, observed_at, expires_at, observations)
      VALUES ($1, $2, $3, $4, gen_random_uuid(), 9e15, now(), now() + interval '1 minute',
              '[{"probe":"codex","status":"missing","version":null,"executableSha256":null,"failure":null}]')`;
    const values = [tenant, p.company, pl.id, inst.id];
    expect(await code(as('app_runtime', ctx(ids.alice!), (c) => c.query(insert, values)))).toBe(
      '42501',
    );
    expect(
      await code(
        as('app_runtime', ctx(ids.alice!), (c) =>
          c.query('UPDATE installation_cli_reports SET sequence = sequence + 1'),
        ),
      ),
    ).toBe('42501');
    expect(
      await code(
        as('app_runtime', ctx(ids.alice!), (c) => c.query('DELETE FROM installation_cli_reports')),
      ),
    ).toBe('42501');
    expect(await code(as('aicos_worker', {}, (c) => c.query(insert, values)))).toBe('42501');
    expect(
      await code(
        as('aicos_worker', {}, (c) =>
          c.query(
            `SELECT * FROM auth.worker_installation_cli_report('x', gen_random_uuid(), gen_random_uuid(), 1, now(), 60, '[]')`,
          ),
        ),
      ),
    ).toBe('42501');
    // Even the owner cannot rewrite a recorded report.
    expect(
      await code(db.su.query('UPDATE installation_cli_reports SET sequence = sequence + 1')),
    ).toBeDefined();
  });
});
