import { describe, expect, it } from 'vitest';
import { loadEnv } from './env.js';

const valid = {
  DATABASE_URL: 'postgres://app_runtime:pw@localhost:5432/aicos',
  OIDC_ISSUER: 'http://localhost:8080/realms/aicos',
  OIDC_AUDIENCE: 'aicos-api',
  OIDC_JWKS_URL: 'http://localhost:8080/realms/aicos/protocol/openid-connect/certs',
  CURSOR_HMAC_KEY: 'k'.repeat(32),
  WORKER_ENVELOPE_KEY: 'w'.repeat(32),
};

describe('loadEnv (M1-05)', () => {
  it('loads the secret store keyring at startup, off when unset (ADR-0047)', () => {
    expect(loadEnv(valid).SECRET_STORE_KEYRING).toBeNull();
    const key = Buffer.alloc(32, 7).toString('base64');
    const ring = loadEnv({
      ...valid,
      SECRET_STORE_MASTER_KEY_REF: '1=env:MK_OLD,2=env:MK_NEW',
      MK_OLD: key,
      MK_NEW: key,
    }).SECRET_STORE_KEYRING;
    expect(ring?.current).toBe(2);
    // A configured but unusable key stops startup without echoing the value.
    let msg = '';
    try {
      loadEnv({ ...valid, SECRET_STORE_MASTER_KEY_REF: 'env:MK_SHORT', MK_SHORT: 'c2hvcnQta2V5' });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/Invalid configuration[\s\S]*MK_SHORT/);
    expect(msg).not.toContain('c2hvcnQta2V5');
    expect(() => loadEnv({ ...valid, SECRET_STORE_MASTER_KEY_REF: 'env:MK_MISSING' })).toThrow(
      /MK_MISSING \(version 1\) is not set/,
    );
  });
  it('accepts a complete configuration and applies defaults', () => {
    const env = loadEnv(valid);
    expect(env.API_PORT).toBe(4000);
    expect(env.MGMT_PORT).toBe(4001);
    expect(env.CORS_ORIGINS).toEqual([]);
  });
  it('enables worker pools by default only for a raw NODE_ENV of development or test (ADR-0035)', () => {
    // The schema defaults NODE_ENV to development; that default must not enable pools.
    expect(loadEnv(valid).NODE_ENV).toBe('development');
    expect(loadEnv(valid).POOLS_ENABLED).toBe(false);
    expect(loadEnv({ ...valid, NODE_ENV: 'production' }).POOLS_ENABLED).toBe(false);
    expect(loadEnv({ ...valid, NODE_ENV: 'development' }).POOLS_ENABLED).toBe(true);
    expect(loadEnv({ ...valid, NODE_ENV: 'test' }).POOLS_ENABLED).toBe(true);
    expect(
      loadEnv({ ...valid, NODE_ENV: 'production', WORKER_POOLS_ENABLED: 'true' }).POOLS_ENABLED,
    ).toBe(true);
    expect(
      loadEnv({ ...valid, NODE_ENV: 'test', WORKER_POOLS_ENABLED: 'false' }).POOLS_ENABLED,
    ).toBe(false);
  });
  it('allows loopback integration targets by default only in development or test (ADR-0036)', () => {
    expect(loadEnv(valid).LOOPBACK_INTEGRATIONS).toBe(false);
    expect(loadEnv({ ...valid, NODE_ENV: 'test' }).LOOPBACK_INTEGRATIONS).toBe(true);
    expect(loadEnv({ ...valid, NODE_ENV: 'development' }).LOOPBACK_INTEGRATIONS).toBe(true);
    expect(
      loadEnv({ ...valid, NODE_ENV: 'production', ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true' })
        .LOOPBACK_INTEGRATIONS,
    ).toBe(true);
    expect(loadEnv({ ...valid, NODE_ENV: 'production' }).LOOPBACK_INTEGRATIONS).toBe(false);
    expect(
      loadEnv({ ...valid, NODE_ENV: 'test', ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'false' })
        .LOOPBACK_INTEGRATIONS,
    ).toBe(false);
  });
  it('allows loopback model endpoints by default only for a raw NODE_ENV of development or test (ADR-0034)', () => {
    // NODE_ENV unset: the schema default (development) must not enable loopback endpoints.
    expect(loadEnv(valid).LOOPBACK_MODELS).toBe(false);
    expect(loadEnv({ ...valid, NODE_ENV: 'production' }).LOOPBACK_MODELS).toBe(false);
    expect(loadEnv({ ...valid, NODE_ENV: 'development' }).LOOPBACK_MODELS).toBe(true);
    expect(loadEnv({ ...valid, NODE_ENV: 'test' }).LOOPBACK_MODELS).toBe(true);
    expect(
      loadEnv({ ...valid, NODE_ENV: 'production', ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'true' })
        .LOOPBACK_MODELS,
    ).toBe(true);
    expect(
      loadEnv({ ...valid, NODE_ENV: 'test', ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'false' })
        .LOOPBACK_MODELS,
    ).toBe(false);
    expect(() => loadEnv({ ...valid, ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'yes' })).toThrow();
  });
  it('allows local git repositories by default only for a raw NODE_ENV of development or test (ADR-0037)', () => {
    expect(loadEnv(valid).LOCAL_GIT_ALLOWED).toBe(false);
    expect(loadEnv({ ...valid, NODE_ENV: 'production' }).LOCAL_GIT_ALLOWED).toBe(false);
    expect(loadEnv({ ...valid, NODE_ENV: 'development' }).LOCAL_GIT_ALLOWED).toBe(true);
    expect(loadEnv({ ...valid, NODE_ENV: 'test' }).LOCAL_GIT_ALLOWED).toBe(true);
    expect(
      loadEnv({ ...valid, NODE_ENV: 'production', ALLOW_LOCAL_GIT_REPOSITORIES: 'true' })
        .LOCAL_GIT_ALLOWED,
    ).toBe(true);
    expect(
      loadEnv({ ...valid, NODE_ENV: 'test', ALLOW_LOCAL_GIT_REPOSITORIES: 'false' })
        .LOCAL_GIT_ALLOWED,
    ).toBe(false);
  });
  it('names each missing key', () => {
    expect(() => loadEnv({})).toThrow(/DATABASE_URL[\s\S]*OIDC_ISSUER[\s\S]*CURSOR_HMAC_KEY/);
  });
  it('rejects a short cursor key without echoing its value', () => {
    let message = '';
    try {
      loadEnv({ ...valid, CURSOR_HMAC_KEY: 'super-secret-short' });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('CURSOR_HMAC_KEY');
    expect(message).not.toContain('super-secret-short');
  });
  it('rejects malformed URLs and ports', () => {
    expect(() => loadEnv({ ...valid, OIDC_ISSUER: 'not a url' })).toThrow(/OIDC_ISSUER/);
    expect(() => loadEnv({ ...valid, API_PORT: '70000' })).toThrow(/API_PORT/);
  });
  it('refuses the migration role as the production runtime connection', () => {
    expect(() =>
      loadEnv({
        ...valid,
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://aicos_owner:x@db/aicos',
      }),
    ).toThrow(/runtime role/);
  });
  it('refuses a service token issuer equal to the OIDC issuer (ADR-0038)', () => {
    expect(() => loadEnv({ ...valid, SERVICE_TOKEN_ISSUER: valid.OIDC_ISSUER })).toThrow(
      /SERVICE_TOKEN_ISSUER: must differ from OIDC_ISSUER/,
    );
    expect(() => loadEnv({ ...valid, SERVICE_TOKEN_ISSUER: `${valid.OIDC_ISSUER}/` })).toThrow(
      /SERVICE_TOKEN_ISSUER/,
    );
    expect(loadEnv(valid).SERVICE_TOKEN_ISSUER).toBe('aicos');
  });
  it('treats an unset NODE_ENV as production for the migration-role guard', () => {
    const owner = { ...valid, DATABASE_URL: 'postgres://aicos_owner:x@db/aicos' };
    expect(() => loadEnv(owner)).toThrow(/runtime role/);
    // An empty NODE_ENV is not a valid value at all (refused before the role check).
    expect(() => loadEnv({ ...owner, NODE_ENV: '' })).toThrow(
      /Invalid configuration:\n {2}NODE_ENV:/,
    );
    expect(() => loadEnv({ ...owner, NODE_ENV: 'production' })).toThrow(/runtime role/);
    expect(loadEnv({ ...owner, NODE_ENV: 'development' }).DATABASE_URL).toContain('aicos_owner');
    expect(loadEnv({ ...owner, NODE_ENV: 'test' }).DATABASE_URL).toContain('aicos_owner');
  });
});
