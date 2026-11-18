import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, withRunTx, type DB } from '@aicos/database';
import {
  masterKeyringFromEnv,
  sealSecret,
  SecretRevoked,
  type MasterKeyring,
} from '@aicos/integrations';
import { resolveInTx } from '../../apps/worker/src/vault.js';
import { pgUrl } from '../support/env.js';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0031_tenant_secrets (INT-001, ADR-0047): ciphertext-only rows under ENABLE+FORCE RLS; members
 * see their tenant's secrets only; the run-bound worker reads (and decrypts) only secrets of its
 * run's company and may only record their use; versions advance exactly with a new value or a
 * revocation; rows are never deleted; the rotation definers are owner-only, expose only wrapped
 * data keys and move a secret exactly one master key forward; secret reference columns accept vault: references.
 */
let db: TestDatabase;
let wdb: Kysely<DB>;
let a: Seeded;
let b: Seeded;
let a2: string; // a second company of tenant a
const runs: Record<string, string> = {};
const ring = masterKeyringFromEnv({
  SECRET_STORE_MASTER_KEY_REF: 'env:TEST_K1',
  TEST_K1: randomBytes(32).toString('base64'),
}) as MasterKeyring;
const sqlState = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const one = async (text: string, params: unknown[]) =>
  (await db.su.query<{ id: string }>(`${text} RETURNING id`, params)).rows[0]!.id;

/** Inserts a sealed secret as the database owner would see it (superuser). */
async function seedSecret(s: Seeded, companyId: string, name: string, value: string) {
  const sealed = sealSecret(ring, { tenantId: s.tenantId, companyId, name, version: 1 }, value);
  return one(
    `INSERT INTO tenant_secrets (tenant_id, company_id, name, value_ct, data_key_ct, key_version, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$7)`,
    [s.tenantId, companyId, name, sealed.valueCt, sealed.dataKeyCt, sealed.keyVersion, s.userId],
  );
}

async function seedRun(s: Seeded, companyId: string, slug: string) {
  const t = [s.tenantId, companyId];
  const project = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,$3,'P')`,
    [...t, `p-${slug}`],
  );
  const task = await one(
    `INSERT INTO tasks (tenant_id, company_id, project_id, title, created_by) VALUES ($1,$2,$3,'T',$4)`,
    [...t, project, s.userId],
  );
  const agent = await one(
    `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
     VALUES ($1,$2,$3,'A','E','x',$4,'{ollama:m}',$5)`,
    [...t, `a-${slug}`, `sha256:${'a'.repeat(64)}`, s.userId],
  );
  return one(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, model_routes)
     VALUES ($1,$2,$3,$4,$5,1,$6,'ollama','m','x',$7,'{}','{}',$8,'{ollama:m}')`,
    [...t, project, task, agent, `sha256:${'a'.repeat(64)}`, `wf-${slug}`, s.userId],
  );
}

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, `ts-a-${randomUUID().slice(0, 6)}`);
  b = await seedTenant(db.su, `ts-b-${randomUUID().slice(0, 6)}`);
  a2 = await one(`INSERT INTO companies (tenant_id, slug, name) VALUES ($1, 'second', 'Second')`, [
    a.tenantId,
  ]);
  await seedSecret(a, a.companyId, 'GITHUB_TOKEN', 'value-a1');
  await seedSecret(a, a2, 'GITHUB_TOKEN', 'value-a2');
  await seedSecret(b, b.companyId, 'GITHUB_TOKEN', 'value-b');
  runs.a1 = await seedRun(a, a.companyId, 'a1');
  runs.b = await seedRun(b, b.companyId, 'b');
  wdb = createDb(pgUrl('aicos_worker', db.name), { max: 2 });
}, 60_000);

afterAll(async () => {
  await wdb?.destroy();
  await db?.drop();
});

describe('tenant_secrets RLS', () => {
  it('lets members see only their own tenant', async () => {
    const names = (s: Seeded, tenantId = s.tenantId) =>
      asRuntime(db.runtimeUrl, { userId: s.userId, tenantId }, async (c) =>
        (await c.query<{ company_id: string }>(`SELECT company_id FROM tenant_secrets`)).rows.map(
          (r) => r.company_id,
        ),
      );
    expect((await names(a)).sort()).toEqual([a.companyId, a2].sort());
    expect(await names(b)).toEqual([b.companyId]);
    // A member of b naming tenant a, and no context at all: nothing.
    expect(await names(b, a.tenantId)).toEqual([]);
    expect(
      await asRuntime(
        db.runtimeUrl,
        {},
        async (c) => (await c.query(`SELECT 1 FROM tenant_secrets`)).rows,
      ),
    ).toEqual([]);
    // The rotation flag is honoured only for the definer functions' owner role.
    expect(
      await asRuntime(db.runtimeUrl, {}, async (c) => {
        await c.query(`SELECT set_config('app.definer', 'secret-store-rotate', true)`);
        return (await c.query(`SELECT 1 FROM tenant_secrets`)).rows;
      }),
    ).toEqual([]);
    // A suspended member sees nothing either.
    const suspended = await seedTenant(db.su, `ts-s-${randomUUID().slice(0, 6)}`, {
      state: 'suspended',
    });
    await seedSecret(suspended, suspended.companyId, 'SUSPENDED_ONE', 'value-s');
    expect(await names(suspended)).toEqual([]);
  });

  it('a member cannot write another tenant, delete, or move a secret', async () => {
    const asA = <T>(fn: (c: pg.Client) => Promise<T>) =>
      asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, fn);
    expect(
      await asA((c) =>
        c
          .query(
            `INSERT INTO tenant_secrets (tenant_id, company_id, name, value_ct, data_key_ct, key_version, created_by, updated_by)
           VALUES ($1,$2,'STOLEN_ONE','\\x00','\\x00',1,$3,$3)`,
            [b.tenantId, b.companyId, a.userId],
          )
          .then(
            () => 'inserted',
            (e: { code?: string }) => e.code,
          ),
      ),
    ).toBe('42501');
    expect(await asA((c) => sqlState(c.query(`DELETE FROM tenant_secrets`)))).toBe('42501');
    expect(
      await asA((c) => sqlState(c.query(`UPDATE tenant_secrets SET name = 'RENAMED_ONE'`))),
    ).toBe('42501');
    expect(
      await asA((c) => sqlState(c.query(`UPDATE tenant_secrets SET company_id = $1`, [a2]))),
    ).toBe('42501');
    // Updating b's row from a's context touches nothing.
    expect(
      await asA(
        async (c) =>
          (
            await c.query(`UPDATE tenant_secrets SET last_used_at = now() WHERE tenant_id = $1`, [
              b.tenantId,
            ])
          ).rowCount,
      ),
    ).toBe(0);
  });

  it('the run-bound worker decrypts only secrets of its run company', async () => {
    const asRun = <T>(s: Seeded, runId: string, fn: Parameters<typeof withRunTx<T>>[2]) =>
      withRunTx(wdb, { tenantId: s.tenantId, runId }, fn);
    await expect(
      asRun(a, runs.a1!, (trx) =>
        resolveInTx(trx, { db: wdb, keyring: ring }, 'vault:GITHUB_TOKEN', a.tenantId, a.companyId),
      ),
    ).resolves.toBe('value-a1');
    // Another company of the same tenant and another tenant's company are invisible.
    await expect(
      asRun(a, runs.a1!, (trx) =>
        resolveInTx(trx, { db: wdb, keyring: ring }, 'vault:GITHUB_TOKEN', a.tenantId, a2),
      ),
    ).rejects.toThrow(/does not exist in this company/);
    await expect(
      asRun(a, runs.a1!, (trx) =>
        resolveInTx(trx, { db: wdb, keyring: ring }, 'vault:GITHUB_TOKEN', b.tenantId, b.companyId),
      ),
    ).rejects.toThrow(/does not exist in this company/);
    // A run of tenant b claiming tenant a's context sees nothing.
    await expect(
      asRun(a, runs.b!, (trx) =>
        resolveInTx(trx, { db: wdb, keyring: ring }, 'vault:GITHUB_TOKEN', a.tenantId, a.companyId),
      ),
    ).rejects.toThrow(/does not exist/);
    // The use was recorded; the worker may change nothing else.
    // (recorded in its own short transaction, after the read)
    await expect
      .poll(
        async () =>
          (
            await db.su.query(`SELECT last_used_at FROM tenant_secrets WHERE company_id = $1`, [
              a.companyId,
            ])
          ).rows[0].last_used_at,
      )
      .not.toBeNull();
    const asWorker = (text: string) =>
      asRun(a, runs.a1!, async (trx) => {
        await sql.raw(text).execute(trx);
      }).then(
        () => undefined,
        (e: { code?: string }) => e.code,
      );
    expect(await asWorker(`UPDATE tenant_secrets SET value_ct = NULL`)).toBe('42501');
    expect(await asWorker(`UPDATE tenant_secrets SET status = 'revoked'`)).toBe('42501');
    expect(await asWorker(`DELETE FROM tenant_secrets`)).toBe('42501');
    expect(
      await asWorker(
        `INSERT INTO tenant_secrets (tenant_id, company_id, name, created_by, updated_by) VALUES ('${a.tenantId}','${a.companyId}','NEW_ONE','${a.userId}','${a.userId}')`,
      ),
    ).toBe('42501');
  });

  it('a revoked secret fails clearly in the worker', async () => {
    const id = await seedSecret(a, a.companyId, 'REVOKED_ONE', 'value-r');
    await db.su.query(
      `UPDATE tenant_secrets SET status = 'revoked', version = 2, value_ct = NULL, data_key_ct = NULL,
              key_version = NULL, revoked_at = now(), revoked_by = $2 WHERE id = $1`,
      [id, a.userId],
    );
    await expect(
      withRunTx(wdb, { tenantId: a.tenantId, runId: runs.a1! }, (trx) =>
        resolveInTx(trx, { db: wdb, keyring: ring }, 'vault:REVOKED_ONE', a.tenantId, a.companyId),
      ),
    ).rejects.toBeInstanceOf(SecretRevoked);
  });
});

describe('tenant_secrets constraints', () => {
  const sealed = (name: string, version: number) =>
    sealSecret(ring, { tenantId: a.tenantId, companyId: a.companyId, name, version }, 'v');

  it('keeps versions exact, never deletes, and re-wraps only upwards', async () => {
    const id = await seedSecret(a, a.companyId, 'GUARDED_ONE', 'v');
    const s2 = sealed('GUARDED_ONE', 2);
    const upd = (set: string, params: unknown[] = []) =>
      sqlState(db.su.query(`UPDATE tenant_secrets SET ${set} WHERE id = $1`, [id, ...params]));
    // A new value must take exactly the next version.
    expect(await upd(`value_ct = $2, data_key_ct = $3`, [s2.valueCt, s2.dataKeyCt])).toBe('23514');
    expect(
      await upd(`value_ct = $2, data_key_ct = $3, version = 3`, [s2.valueCt, s2.dataKeyCt]),
    ).toBe('23514');
    expect(await upd(`value_ct = $2, version = 2`, [s2.valueCt])).toBe('23514'); // same data key
    expect(
      await upd(`value_ct = $2, data_key_ct = $3, version = 2`, [s2.valueCt, s2.dataKeyCt]),
    ).toBeUndefined();
    // Using or listing never changes the version.
    expect(await upd(`last_used_at = now(), version = 3`)).toBe('23514');
    expect(await upd(`last_used_at = now()`)).toBeUndefined();
    expect(await upd(`updated_by = $2`, [b.userId])).toBe('23514');
    // Re-wrapping moves only to a newer master key, with a new wrapped key.
    expect(await upd(`key_version = 0`)).toBe('23514');
    expect(await upd(`key_version = 2`)).toBe('23514');
    expect(await upd(`data_key_ct = $2`, [sealed('GUARDED_ONE', 2).dataKeyCt])).toBe('23514');
    expect(await upd(`name = 'OTHER_NAME'`)).toBe('23514');
    // Even the superuser cannot delete: revocation keeps a tombstone.
    expect(await sqlState(db.su.query(`DELETE FROM tenant_secrets WHERE id = $1`, [id]))).toBe(
      '42501',
    );
    // Active rows carry ciphertext; a revocation needs its actor and time.
    expect(await upd(`status = 'revoked', version = 3`)).toBe('23514');
    expect(
      await sqlState(
        db.su.query(
          `INSERT INTO tenant_secrets (tenant_id, company_id, name, created_by, updated_by) VALUES ($1,$2,'EMPTY_ONE',$3,$3)`,
          [a.tenantId, a.companyId, a.userId],
        ),
      ),
    ).toBe('23514');
    for (const bad of ['lower', 'AB', '_LEADING'])
      expect(
        await sqlState(
          db.su.query(
            `INSERT INTO tenant_secrets (tenant_id, company_id, name, value_ct, data_key_ct, key_version, created_by, updated_by)
             VALUES ($1,$2,$3,$4,$5,1,$6,$6)`,
            [a.tenantId, a.companyId, bad, s2.valueCt, s2.dataKeyCt, a.userId],
          ),
        ),
      ).toBe('23514');
    // One name per company; a company of another tenant is refused by the composite FK.
    expect(
      await sqlState(
        db.su.query(
          `INSERT INTO tenant_secrets (tenant_id, company_id, name, value_ct, data_key_ct, key_version, created_by, updated_by)
           VALUES ($1,$2,'GUARDED_ONE',$3,$4,1,$5,$5)`,
          [a.tenantId, a.companyId, s2.valueCt, s2.dataKeyCt, a.userId],
        ),
      ),
    ).toBe('23505');
    expect(
      await sqlState(
        db.su.query(
          `INSERT INTO tenant_secrets (tenant_id, company_id, name, value_ct, data_key_ct, key_version, created_by, updated_by)
           VALUES ($1,$2,'FOREIGN_ONE',$3,$4,1,$5,$5)`,
          [a.tenantId, b.companyId, s2.valueCt, s2.dataKeyCt, a.userId],
        ),
      ),
    ).toBe('23503');
  });

  it('rotation definers are owner-only, expose only wrapped data keys and move one version up', async () => {
    // The API role cannot call them at all (rotation is the operator CLI, as aicos_owner).
    for (const q of [
      `SELECT * FROM auth.secret_store_rewrap_batch(2, NULL, 500)`,
      `SELECT auth.secret_store_rewrap(gen_random_uuid(), 1, 1, 2, '\\x00')`,
      `SELECT auth.secret_store_pending(2)`,
    ])
      expect(await asRuntime(db.runtimeUrl, {}, (c) => sqlState(c.query(q)))).toBe('42501');
    const owner = new pg.Client({ connectionString: db.ownerUrl });
    await owner.connect();
    try {
      const rows = (await owner.query(`SELECT * FROM auth.secret_store_rewrap_batch(2, NULL, 500)`))
        .rows;
      expect(rows.length).toBeGreaterThanOrEqual(4);
      expect(Object.keys(rows[0]!).sort()).toEqual(
        ['company_id', 'data_key_ct', 'id', 'key_version', 'name', 'tenant_id', 'version'].sort(),
      );
      // Nothing at or above the current version.
      expect(
        (await owner.query(`SELECT * FROM auth.secret_store_rewrap_batch(1, NULL, 500)`)).rows,
      ).toEqual([]);
      const pending = async () =>
        Number((await owner.query(`SELECT auth.secret_store_pending(2) AS n`)).rows[0].n);
      expect(await pending()).toBe(rows.length);
      const r = rows[0] as { id: string; version: number; key_version: number };
      const call = async (from: number, to: number, version = r.version) =>
        (
          await owner.query<{ ok: boolean }>(
            `SELECT auth.secret_store_rewrap($1, $2, $3, $4, $5) AS ok`,
            [r.id, version, from, to, randomBytes(60)],
          )
        ).rows[0]!.ok;
      expect(await call(1, 1)).toBe(false);
      expect(await call(2, 1)).toBe(false);
      expect(await call(1, 3)).toBe(false); // only one version forward
      expect(await call(1, 2, r.version + 5)).toBe(false); // the secret changed meanwhile
      expect(await call(3, 4)).toBe(false); // not wrapped with that key
    } finally {
      await owner.end();
    }
  });

  it('secret reference columns accept vault: and env: references only', async () => {
    const constraints = await db.su.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conname IN ('connections_credential_ref_check','connections_webhook_secret_ref_check',
          'model_endpoints_credential_ref_check','event_subscriptions_secret_ref_check',
          'signal_sources_secret_ref_check')`,
    );
    expect(constraints.rows).toHaveLength(5);
    for (const { def } of constraints.rows) expect(def).toContain('(env|vault):');
    const ins = (ref: string) =>
      sqlState(
        db.su.query(
          `INSERT INTO signal_sources (tenant_id, company_id, name, secret_ref, created_by) VALUES ($1,$2,'S',$3,$4)`,
          [a.tenantId, a.companyId, ref, a.userId],
        ),
      );
    expect(await ins('vault:SIGNAL_SECRET')).toBeUndefined();
    expect(await ins('env:SIGNAL_SECRET')).toBeUndefined();
    for (const bad of ['vault:lower', 'file:/etc/passwd', 'vault:A'])
      expect(await ins(bad)).toBe('23514');
  });
});
