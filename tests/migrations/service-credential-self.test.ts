import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0033_service_credential_self (LIF-009, ADR-0038 decision 4): the two narrow definers a build
 * token relies on. They return a credential's own identifiers only for the exact client id and
 * secret hash (or the credential id), never a revoked credential, never the secret hash, and the
 * `service-token` definer setting does not leak into the caller's transaction.
 */
let db: TestDatabase;
let a: Seeded;
const ids: Record<string, string> = {};
const sha = (s: string) => `sha256:${createHash('sha256').update(s).digest('hex')}`;
const one = async (text: string, params: unknown[]) =>
  (await db.su.query<{ id: string }>(`${text} RETURNING id`, params)).rows[0]!.id;

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'cred-self');
  const project = await one(
    `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'proj','P')`,
    [a.tenantId, a.companyId],
  );
  const product = await one(
    `INSERT INTO products (tenant_id, company_id, slug, name) VALUES ($1,$2,'commerce','Commerce')`,
    [a.tenantId, a.companyId],
  );
  ids.app = await one(
    `INSERT INTO applications (tenant_id, company_id, product_id, owning_project_id, slug, name) VALUES ($1,$2,$3,$4,'orders','Orders')`,
    [a.tenantId, a.companyId, product, project],
  );
  const cred = (client: string, secret: string, revoked: boolean) =>
    one(
      `INSERT INTO service_credentials (tenant_id, company_id, application_id, client_id, secret_sha256, environment, created_by, revoked_at)
       VALUES ($1,$2,$3,$4,$5,'staging',$6,$7)`,
      [
        a.tenantId,
        a.companyId,
        ids.app,
        client,
        sha(secret),
        a.userId,
        revoked ? new Date() : null,
      ],
    );
  ids.live = await cred('svc_live_live_live_live_1', 'live-secret', false);
  ids.revoked = await cred('svc_gone_gone_gone_gone_1', 'gone-secret', true);
});

afterAll(async () => {
  await db.drop();
});

describe('auth.service_credential / auth.service_credential_active', () => {
  it('returns the live credential for its exact secret, nothing otherwise', async () => {
    const rows = await asRuntime(db.runtimeUrl, {}, async (c) => {
      const ok = await c.query(`SELECT * FROM auth.service_credential($1, $2)`, [
        'svc_live_live_live_live_1',
        sha('live-secret'),
      ]);
      const wrong = await c.query(`SELECT * FROM auth.service_credential($1, $2)`, [
        'svc_live_live_live_live_1',
        sha('other'),
      ]);
      const revoked = await c.query(`SELECT * FROM auth.service_credential($1, $2)`, [
        'svc_gone_gone_gone_gone_1',
        sha('gone-secret'),
      ]);
      // The definer setting does not outlive the call: the table stays closed to the caller.
      const after = await c.query(`SELECT current_setting('app.definer', true) AS d`);
      return { ok: ok.rows, wrong: wrong.rows, revoked: revoked.rows, definer: after.rows[0].d };
    });
    expect(rows.ok).toEqual([
      {
        credential_id: ids.live,
        tenant_id: a.tenantId,
        application_id: ids.app,
        environment: 'staging',
      },
    ]);
    expect(rows.wrong).toEqual([]);
    expect(rows.revoked).toEqual([]);
    expect(rows.definer).toBe('');
  });

  it('re-checks a credential by id: revoked or unknown ids return nothing', async () => {
    const rows = await asRuntime(db.runtimeUrl, {}, async (c) => ({
      live: (await c.query(`SELECT * FROM auth.service_credential_active($1)`, [ids.live])).rows,
      revoked: (await c.query(`SELECT * FROM auth.service_credential_active($1)`, [ids.revoked]))
        .rows,
      unknown: (
        await c.query(`SELECT * FROM auth.service_credential_active($1)`, [
          '00000000-0000-4000-8000-000000000000',
        ])
      ).rows,
    }));
    expect(rows.live).toEqual([
      {
        tenant_id: a.tenantId,
        application_id: ids.app,
        environment: 'staging',
        client_id: 'svc_live_live_live_live_1',
      },
    ]);
    expect(rows.revoked).toEqual([]);
    expect(rows.unknown).toEqual([]);
  });

  it('only app_runtime may execute them; the worker role and PUBLIC may not', async () => {
    const r = await db.su.query<{ fn: string; runtime: boolean; worker: boolean; public: boolean }>(
      `SELECT f AS fn,
              has_function_privilege('app_runtime', f, 'EXECUTE') AS runtime,
              has_function_privilege('aicos_worker', f, 'EXECUTE') AS worker,
              EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                       WHERE p.oid = f::regprocedure AND x.grantee = 0) AS public
         FROM unnest(ARRAY['auth.service_credential(text,text)','auth.service_credential_active(uuid)']) f`,
    );
    for (const row of r.rows)
      expect(row).toMatchObject({ runtime: true, worker: false, public: false });
  });
});
