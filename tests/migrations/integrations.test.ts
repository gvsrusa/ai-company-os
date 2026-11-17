import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asRuntime,
  createTestDatabase,
  seedTenant,
  type Seeded,
  type TestDatabase,
} from '../support/db.js';

/**
 * 0017_integrations constraints (INT-001/005/007/012, ADR-0036): the per-tenant service principal
 * (no OIDC identity, role `service`, audited as service, invisible in the member directory),
 * connection kinds and immutability, the outbox company derivation and cross-tenant claim lease,
 * event subscriptions and immutable delivery attempts, and the service-only outbox access.
 */
let db: TestDatabase;
let a: Seeded;
let b: Seeded;
const sqlState = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

async function committed<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: db.runtimeUrl });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}
const servicePrincipal = (tenantId: string) =>
  committed(
    async (c) =>
      (await c.query<{ id: string }>(`SELECT auth.service_principal($1) AS id`, [tenantId]))
        .rows[0]!.id,
  );

beforeAll(async () => {
  db = await createTestDatabase();
  a = await seedTenant(db.su, 'int-alpha');
  b = await seedTenant(db.su, 'int-beta');
});
afterAll(async () => db?.drop());

describe('service principal', () => {
  it('is created once per tenant with no OIDC identity and an active service membership', async () => {
    const s1 = await servicePrincipal(a.tenantId);
    const s2 = await servicePrincipal(a.tenantId);
    const sb = await servicePrincipal(b.tenantId);
    expect(s1).toBe(s2);
    expect(sb).not.toBe(s1);
    const u = await db.su.query(`SELECT * FROM users WHERE id = $1`, [s1]);
    expect(u.rows[0]).toMatchObject({
      kind: 'service',
      oidc_issuer: null,
      oidc_subject: null,
      service_tenant_id: a.tenantId,
    });
    const m = await db.su.query(
      `SELECT tenant_id, role, state FROM memberships WHERE user_id = $1`,
      [s1],
    );
    expect(m.rows).toEqual([{ tenant_id: a.tenantId, role: 'service', state: 'active' }]);
  });

  it('refuses an unknown tenant and a service user with an OIDC identity', async () => {
    expect(await sqlState(servicePrincipal(randomUUID()))).toBe('23503');
    expect(
      await sqlState(
        db.su.query(
          `INSERT INTO users (kind, service_tenant_id, display_name, oidc_issuer, oidc_subject) VALUES ('service', $1, 'x', 'iss', 'sub')`,
          [b.tenantId],
        ),
      ),
    ).toBe('23514');
    expect(
      await sqlState(db.su.query(`INSERT INTO users (display_name) VALUES ('no identity')`)),
    ).toBe('23514');
  });

  it('cannot be reached through the OIDC mapping (no token maps to it)', async () => {
    const s = await servicePrincipal(a.tenantId);
    // A mapping without an issuer/subject is refused; any real (issuer, subject) is a person.
    expect(
      await sqlState(committed((c) => c.query(`SELECT auth.upsert_oidc_user(NULL, NULL, 'x')`))),
    ).toBe('23514');
    const mapped = await committed(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT auth.upsert_oidc_user('http://localhost:8080/realms/aicos', $1, 'AI Company OS service') AS id`,
            [s],
          )
        ).rows[0]!.id,
    );
    expect(mapped).not.toBe(s);
    expect((await db.su.query(`SELECT kind FROM users WHERE id = $1`, [mapped])).rows[0].kind).toBe(
      'human',
    );
  });

  it('is an active member for RLS in its own tenant only', async () => {
    const s = await servicePrincipal(a.tenantId);
    await asRuntime(db.runtimeUrl, { userId: s, tenantId: a.tenantId }, async (c) => {
      expect((await c.query(`SELECT auth.is_active_member() AS m`)).rows[0].m).toBe(true);
      expect((await c.query(`SELECT id FROM companies`)).rows.map((r) => r.id)).toEqual([
        a.companyId,
      ]);
    });
    await asRuntime(db.runtimeUrl, { userId: s, tenantId: b.tenantId }, async (c) => {
      expect((await c.query(`SELECT auth.is_active_member() AS m`)).rows[0].m).toBe(false);
      expect((await c.query(`SELECT id FROM companies`)).rows).toEqual([]);
    });
  });

  it('audits only as service; a person audits only as human', async () => {
    const s = await servicePrincipal(a.tenantId);
    const audit = (c: pg.Client, type: string, actor: string) =>
      c.query(
        `INSERT INTO audit_events (tenant_id, actor_type, actor_id, action, resource_type, correlation_id) VALUES ($1,$2,$3,'x.y','x',$4)`,
        [a.tenantId, type, actor, randomUUID()],
      );
    await asRuntime(db.runtimeUrl, { userId: s, tenantId: a.tenantId }, async (c) => {
      expect(await sqlState(audit(c, 'human', s))).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: s, tenantId: a.tenantId }, async (c) => {
      expect(await sqlState(audit(c, 'service', s))).toBeUndefined();
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(await sqlState(audit(c, 'service', a.userId))).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(await sqlState(audit(c, 'human', a.userId))).toBeUndefined();
    });
  });

  it('is absent from the member directory', async () => {
    await servicePrincipal(a.tenantId);
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      const r = await c.query(`SELECT user_id, role FROM auth.tenant_members()`);
      expect(r.rows).toEqual([{ user_id: a.userId, role: 'owner' }]);
    });
  });

  it('the runtime role cannot create users or memberships directly', async () => {
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(
        await sqlState(
          c.query(
            `INSERT INTO users (kind, service_tenant_id, display_name) VALUES ('service',$1,'x')`,
            [a.tenantId],
          ),
        ),
      ).toBe('42501');
    });
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(
        await sqlState(
          c.query(`INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1,$2,'service')`, [
            a.tenantId,
            a.userId,
          ]),
        ),
      ).toBe('42501');
    });
  });
});

describe('connections', () => {
  const insert = (fields: Record<string, unknown>) => {
    const row = {
      tenant_id: a.tenantId,
      company_id: a.companyId,
      display_name: 'C',
      created_by: a.userId,
      ...fields,
    };
    const cols = Object.keys(row);
    return db.su.query<{ id: string }>(
      `INSERT INTO connections (${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`,
      Object.values(row),
    );
  };

  it('requires an alias for non-GitHub kinds and a credential for GitHub and Postgres', async () => {
    expect(await sqlState(insert({ provider: 'http', config: '{}' }))).toBe('23514');
    expect(await sqlState(insert({ provider: 'postgres', alias: 'warehouse' }))).toBe('23514');
    expect(await sqlState(insert({ provider: 'ftp', alias: 'x1' }))).toBe('23514');
    expect(await sqlState(insert({ provider: 'mcp', alias: 'Bad_Alias' }))).toBe('23514');
    expect(
      await sqlState(insert({ provider: 'mcp', alias: 'docs', webhook_secret_ref: 'env:T_X_ABC' })),
    ).toBe('23514');
    expect(await sqlState(insert({ provider: 'mcp', alias: 'docs' }))).toBeUndefined();
    expect(await sqlState(insert({ provider: 'http', alias: 'docs' }))).toBe('23505');
  });

  it('keeps kind, alias, target and network scope; revocation is terminal', async () => {
    const id = (
      await insert({
        provider: 'http',
        alias: 'orders',
        config: JSON.stringify({ baseUrl: 'https://x.test', allowedPaths: ['/a'] }),
      })
    ).rows[0]!.id;
    for (const set of [
      `alias = 'other'`,
      `config = '{}'`,
      `allow_private_network = true`,
      `provider = 'mcp'`,
    ])
      expect(await sqlState(db.su.query(`UPDATE connections SET ${set} WHERE id = $1`, [id]))).toBe(
        '23514',
      );
    expect(
      await sqlState(db.su.query(`UPDATE connections SET status = 'revoked' WHERE id = $1`, [id])),
    ).toBe('23514');
    await db.su.query(
      `UPDATE connections SET status = 'revoked', revoked_at = now(), revoked_by = $2 WHERE id = $1`,
      [id, a.userId],
    );
    expect(
      await sqlState(db.su.query(`UPDATE connections SET display_name = 'x' WHERE id = $1`, [id])),
    ).toBe('23514');
  });
});

describe('outbox relay', () => {
  const outbox = async (s: Seeded, aggregateType: string, aggregateId: string) =>
    (
      await db.su.query<{ id: string; company_id: string | null }>(
        `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
         VALUES ($1,'ThingHappened',$2,$3,1,'{}') RETURNING id, company_id`,
        [s.tenantId, aggregateType, aggregateId],
      )
    ).rows[0]!;

  it('derives the company from the aggregate, never from the inserter', async () => {
    expect((await outbox(a, 'company', a.companyId)).company_id).toBe(a.companyId);
    const p = await db.su.query<{ id: string }>(
      `INSERT INTO projects (tenant_id, company_id, slug, name) VALUES ($1,$2,'proj-x','P') RETURNING id`,
      [a.tenantId, a.companyId],
    );
    expect((await outbox(a, 'project', p.rows[0]!.id)).company_id).toBe(a.companyId);
    // Another tenant's aggregate id resolves to nothing.
    expect((await outbox(b, 'project', p.rows[0]!.id)).company_id).toBeNull();
    expect((await outbox(a, 'tenant', a.tenantId)).company_id).toBeNull();
    expect((await outbox(a, 'no such thing', a.tenantId)).company_id).toBeNull();
    const forged = await db.su.query<{ company_id: string | null }>(
      `INSERT INTO outbox_events (tenant_id, company_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
       VALUES ($1,$2,'X','tenant',$1,1,'{}') RETURNING company_id`,
      [a.tenantId, b.companyId],
    );
    expect(forged.rows[0]!.company_id).toBeNull();
  });

  it('claims due events once across concurrent claimers (lease + SKIP LOCKED)', async () => {
    await db.su.query(`UPDATE outbox_events SET published_at = now() WHERE published_at IS NULL`);
    const mine = [await outbox(a, 'company', a.companyId), await outbox(b, 'company', b.companyId)];
    const claim = () =>
      committed(
        async (c) =>
          (
            await c.query<{ tenant_id: string; claim_token: string; event_ids: string[] }>(
              `SELECT * FROM auth.claim_outbox_events(50, 60)`,
            )
          ).rows,
      );
    const [r1, r2] = await Promise.all([claim(), claim()]);
    const ids = [...r1, ...r2].flatMap((r) => r.event_ids);
    expect(ids.sort()).toEqual(mine.map((m) => m.id).sort());
    expect(await claim()).toEqual([]);
    expect(
      await sqlState(committed((c) => c.query(`SELECT * FROM auth.claim_outbox_events(51, 60)`))),
    ).toBe('22023');
  });

  it('only the service principal reads or advances the outbox', async () => {
    const e = await outbox(a, 'company', a.companyId);
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect((await c.query(`SELECT id FROM outbox_events`)).rows).toEqual([]);
      expect((await c.query(`UPDATE outbox_events SET published_at = now()`)).rowCount).toBe(0);
    });
    const s = await servicePrincipal(a.tenantId);
    await asRuntime(db.runtimeUrl, { userId: s, tenantId: a.tenantId }, async (c) => {
      const r = await c.query(`SELECT id FROM outbox_events WHERE id = $1`, [e.id]);
      expect(r.rows).toHaveLength(1);
      const other = await c.query(`SELECT id FROM outbox_events WHERE tenant_id = $1`, [
        b.tenantId,
      ]);
      expect(other.rows).toEqual([]);
      expect(await sqlState(c.query(`UPDATE outbox_events SET payload = '{}'`))).toBe('42501');
    });
  });
});

describe('event subscriptions and deliveries', () => {
  const sub = (fields: Record<string, unknown> = {}) =>
    db.su.query<{ id: string }>(
      `INSERT INTO event_subscriptions (tenant_id, company_id, name, event_types, target_url, secret_ref, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [
        a.tenantId,
        a.companyId,
        fields.name ?? 'S',
        fields.event_types ?? ['ConnectionCreated'],
        fields.target_url ?? 'https://hooks.example.test/aicos',
        fields.secret_ref ?? 'env:T_X_SECRET',
        a.userId,
      ],
    );

  it('validates event types and target URLs', async () => {
    expect(await sqlState(sub({ event_types: [] }))).toBe('23514');
    expect(await sqlState(sub({ event_types: ['lower'] }))).toBe('23514');
    expect(await sqlState(sub({ target_url: 'http://hooks.example.test/x' }))).toBe('23514');
    expect(await sqlState(sub({ target_url: 'https://u:p@hooks.example.test/x' }))).toBe('23514');
    expect(await sqlState(sub({ target_url: 'http://127.0.0.1:9999/x' }))).toBeUndefined();
  });

  it('delivery attempts are unique per attempt number, immutable and written only by the service', async () => {
    const s = (await sub()).rows[0]!.id;
    const e = (
      await db.su.query<{ id: string }>(
        `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
         VALUES ($1,'ConnectionCreated','company',$2,1,'{}') RETURNING id`,
        [a.tenantId, a.companyId],
      )
    ).rows[0]!.id;
    const attempt = (c: pg.Client | pg.Client, n: number) =>
      c.query(
        `INSERT INTO event_deliveries (tenant_id, company_id, subscription_id, event_id, event_type, attempt, outcome, error, duration_ms)
         VALUES ($1,$2,$3,$4,'ConnectionCreated',$5,'failed','HTTP 500',3)`,
        [a.tenantId, a.companyId, s, e, n],
      );
    await asRuntime(db.runtimeUrl, { userId: a.userId, tenantId: a.tenantId }, async (c) => {
      expect(await sqlState(attempt(c, 1))).toBe('42501');
    });
    const svc = await servicePrincipal(a.tenantId);
    await committed(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.user_id',$1,true), set_config('app.tenant_id',$2,true)`,
        [svc, a.tenantId],
      );
      await attempt(c, 1);
      await c.query('COMMIT');
    });
    expect(await sqlState(attempt(db.su, 1))).toBe('23505');
    expect(await sqlState(attempt(db.su, 9))).toBe('23514');
    expect(await sqlState(db.su.query(`UPDATE event_deliveries SET outcome = 'delivered'`))).toBe(
      '42501',
    );
  });

  it('keeps its target and secret; revocation is terminal', async () => {
    const s = (await sub()).rows[0]!.id;
    expect(
      await sqlState(
        db.su.query(
          `UPDATE event_subscriptions SET target_url = 'https://evil.test/' WHERE id = $1`,
          [s],
        ),
      ),
    ).toBe('23514');
    await db.su.query(
      `UPDATE event_subscriptions SET status = 'revoked', revoked_at = now(), revoked_by = $2 WHERE id = $1`,
      [s, a.userId],
    );
    expect(
      await sqlState(
        db.su.query(`UPDATE event_subscriptions SET status = 'active' WHERE id = $1`, [s]),
      ),
    ).toBe('23514');
  });
});

describe('artifacts', () => {
  it('accept CSV data exports', async () => {
    const bytes = Buffer.from('a,b\n1,2\n');
    expect(
      await sqlState(
        db.su.query(
          `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes)
           VALUES ($1,$2,'data_export','text/csv; charset=utf-8',$3,$4,$5)`,
          [a.tenantId, a.companyId, `sha256:${'0'.repeat(64)}`, bytes.length, bytes],
        ),
      ),
    ).toBeUndefined();
  });
});
