import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { migrateTo, migrateToLatest } from '@aicos/database';
import { pgUrl } from './env.js';

export interface TestDatabase {
  name: string;
  ownerUrl: string;
  runtimeUrl: string;
  superUrl: string;
  /** Superuser client (bypasses RLS) for arranging and asserting raw state. */
  su: pg.Client;
  drop(): Promise<void>;
}

/** Creates an isolated, uniquely named database owned by aicos_owner, optionally migrated. */
export async function createTestDatabase(
  migrate: 'latest' | 'none' | string = 'latest',
): Promise<TestDatabase> {
  const name = `aicos_t_${randomBytes(6).toString('hex')}`;
  const tmpl = migrate === 'latest' && process.env.AICOS_TEST_TEMPLATE_DB;
  const admin = new pg.Client({ connectionString: pgUrl('aicos_owner', 'postgres') });
  await admin.connect();
  try {
    if (tmpl) {
      await admin.query('SELECT pg_advisory_lock(72839104)');
      try {
        await admin.query(`CREATE DATABASE ${name} TEMPLATE ${pg.escapeIdentifier(tmpl)}`);
      } finally {
        await admin.query('SELECT pg_advisory_unlock(72839104)');
      }
    } else {
      await admin.query(`CREATE DATABASE ${name}`);
    }
  } finally {
    await admin.end();
  }

  const db = {
    name,
    ownerUrl: pgUrl('aicos_owner', name),
    runtimeUrl: pgUrl('app_runtime', name),
    superUrl: pgUrl('postgres', name),
  };
  if (migrate === 'latest') {
    if (!tmpl) await migrateToLatest(db.ownerUrl);
  } else if (migrate !== 'none') await migrateTo(db.ownerUrl, migrate);

  const su = new pg.Client({ connectionString: db.superUrl });
  await su.connect();
  return {
    ...db,
    su,
    async drop() {
      await su.end();
      const s = new pg.Client({ connectionString: pgUrl('postgres', 'postgres') });
      await s.connect();
      await s.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await s.end();
    },
  };
}

export interface Seeded {
  tenantId: string;
  userId: string;
  companyId: string;
}

/** Arrange a tenant/user/membership/company directly (superuser; bypasses RLS). */
export async function seedTenant(
  su: pg.Client,
  slug: string,
  opts: { role?: string; state?: string; subject?: string } = {},
): Promise<Seeded> {
  const user = await su.query<{ id: string }>(
    `INSERT INTO users (oidc_issuer, oidc_subject, display_name) VALUES ('http://localhost:8080/realms/aicos', $1, $2) RETURNING id`,
    [opts.subject ?? `sub-${slug}-${randomBytes(4).toString('hex')}`, `User ${slug}`],
  );
  const userId = user.rows[0]!.id;
  const t = await su.query<{ id: string }>(
    `INSERT INTO tenants (slug, name) VALUES ($1, $2) RETURNING id`,
    [slug, `Tenant ${slug}`],
  );
  const tenantId = t.rows[0]!.id;
  await su.query(
    `INSERT INTO memberships (tenant_id, user_id, role, state) VALUES ($1, $2, $3, $4)`,
    [tenantId, userId, opts.role ?? 'owner', opts.state ?? 'active'],
  );
  const c = await su.query<{ id: string }>(
    `INSERT INTO companies (tenant_id, slug, name) VALUES ($1, $2, $3) RETURNING id`,
    [tenantId, `${slug}-co`, `Company ${slug}`],
  );
  return { tenantId, userId, companyId: c.rows[0]!.id };
}

/** Runtime-role client with the given transaction-local context; always rolled back. */
export async function asRuntime<T>(
  runtimeUrl: string,
  ctx: { userId?: string; tenantId?: string },
  fn: (c: pg.Client) => Promise<T>,
): Promise<T> {
  const c = new pg.Client({ connectionString: runtimeUrl });
  await c.connect();
  try {
    await c.query('BEGIN');
    if (ctx.userId) await c.query(`SELECT set_config('app.user_id', $1, true)`, [ctx.userId]);
    if (ctx.tenantId) await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.tenantId]);
    return await fn(c);
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    await c.end();
  }
}
