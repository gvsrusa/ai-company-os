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
    // Remove databases leaked by interrupted runs.
    const stale = await c.query<{ datname: string }>(
      `SELECT datname FROM pg_database WHERE datname LIKE 'aicos_t_%'`,
    );
    for (const { datname } of stale.rows)
      await c.query(`DROP DATABASE IF EXISTS ${datname} WITH (FORCE)`);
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
  return async () => undefined;
}
