/** DEV-ONLY defaults matching infrastructure/compose/dev.yml. Override via environment. */
const host = process.env.TEST_PG_HOST ?? '127.0.0.1';
const port = process.env.POSTGRES_PORT ?? '55432';
const pw = {
  su: process.env.POSTGRES_SUPERUSER_PASSWORD ?? 'dev-only-postgres',
  owner: process.env.AICOS_OWNER_PASSWORD ?? 'dev-only-owner',
  runtime: process.env.AICOS_RUNTIME_PASSWORD ?? 'dev-only-runtime',
  worker: process.env.AICOS_WORKER_PASSWORD ?? 'dev-only-worker',
};

export function pgUrl(
  role: 'postgres' | 'aicos_owner' | 'app_runtime' | 'aicos_worker',
  database: string,
): string {
  const password =
    role === 'postgres'
      ? pw.su
      : role === 'aicos_owner'
        ? pw.owner
        : role === 'aicos_worker'
          ? pw.worker
          : pw.runtime;
  return `postgres://${role}:${encodeURIComponent(password)}@${host}:${port}/${database}`;
}

export const OIDC = {
  issuer: process.env.OIDC_ISSUER ?? 'http://localhost:8080/realms/aicos',
  tokenUrl: `${process.env.OIDC_ISSUER ?? 'http://localhost:8080/realms/aicos'}/protocol/openid-connect/token`,
  jwksUrl: `${process.env.OIDC_ISSUER ?? 'http://localhost:8080/realms/aicos'}/protocol/openid-connect/certs`,
  audience: 'aicos-api',
  testClientId: 'aicos-test',
  password: 'dev-only-Password1!',
};

export const TEST_ENVELOPE_KEY = 'test-only-envelope-key-0123456789abcdef';
