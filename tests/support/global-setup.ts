import { randomBytes } from 'node:crypto';
import { migrateToLatest } from '@aicos/database';
import pg from 'pg';
import { pgUrl, OIDC } from './env.js';

/** Fails fast with an actionable message when the local stack is not running. */
export default async function setup(): Promise<() => Promise<void>> {
  const c = new pg.Client({
    connectionString: pgUrl('postgres', 'postgres'),
    connectionTimeoutMillis: 3000,
  });
  try {
    await c.connect();
  } catch (err) {
    throw new Error('PostgreSQL unavailable. Run `pnpm infra:up` first.', { cause: err });
  } finally {
    await c.end().catch(() => undefined);
  }
  const res = await fetch(`${OIDC.issuer}/.well-known/openid-configuration`).catch(
    (e: unknown) => e,
  );
  if (!(res instanceof Response) || !res.ok)
    throw new Error('Keycloak unavailable. Run `pnpm infra:up` first.');
  const { Connection } = await import('@temporalio/client');
  const conn = await Connection.connect({
    address: process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
    connectTimeout: 3000,
  }).catch((e: unknown) => {
    throw new Error('Temporal unavailable. Run `pnpm infra:up` first.', { cause: e });
  });
  await conn.close();
  const tmpl = `aicos_test_tmpl_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Pool({ connectionString: pgUrl('postgres', 'postgres'), max: 1 });
  const dropTemplate = () => admin.query(`DROP DATABASE IF EXISTS ${tmpl} WITH (FORCE)`);
  try {
    await admin.query(`CREATE DATABASE ${tmpl} OWNER aicos_owner`);
    try {
      await migrateToLatest(pgUrl('aicos_owner', tmpl));
      await admin.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [tmpl],
      );
    } catch (err) {
      await dropTemplate();
      throw err;
    }
  } catch (err) {
    await admin.end();
    throw err;
  }
  process.env.AICOS_TEST_TEMPLATE_DB = tmpl;
  return async () => {
    delete process.env.AICOS_TEST_TEMPLATE_DB;
    try {
      await dropTemplate();
    } finally {
      await admin.end();
    }
  };
}
