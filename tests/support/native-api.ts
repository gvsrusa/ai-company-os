import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { expect } from 'vitest';
import type { ApiClient } from './api.js';
import { OIDC, TEST_ENVELOPE_KEY } from './env.js';

export async function startNative(databaseUrl: string, env: Record<string, string> = {}) {
  const binary = process.env.AICOS_API_BIN;
  const child = spawn(
    binary || 'cargo',
    binary ? [] : ['run', '--quiet', '--locked', '--bin', 'aicos-api'],
    {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: {
        ...process.env,
        API_PORT: '0',
        WORKER_ENVELOPE_KEY: TEST_ENVELOPE_KEY,
        MGMT_PORT: '0',
        DATABASE_POOL_MAX: '4',
        CORS_ORIGINS: '',
        DATABASE_URL: databaseUrl,
        CURSOR_HMAC_KEY: 'test-only-cursor-key-0123456789abcdef',
        OIDC_ISSUER: OIDC.issuer,
        OIDC_AUDIENCE: OIDC.audience,
        OIDC_JWKS_URL: OIDC.jwksUrl,
        ...env,
      },
    },
  );
  await once(child, 'spawn');
  let output = '';
  for await (const chunk of child.stdout!) {
    output += String(chunk);
    const port = /listening on 127\.0\.0\.1:(\d+)\n/.exec(output)?.[1];
    const ops = /management on 127\.0\.0\.1:(\d+)\n/.exec(output)?.[1];
    if (port && ops)
      return {
        child,
        publicUrl: 'http://127.0.0.1:' + port,
        managementUrl: 'http://127.0.0.1:' + ops,
      };
  }
  throw new Error('Rust API exited before both listeners started');
}

export async function stopNative(child?: ChildProcess) {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, 'exit');
    child.kill('SIGTERM');
    await closed;
  }
}

export async function compareApiRead(
  native: ApiClient,
  original: ApiClient,
  path: string,
  headers: Record<string, string>,
) {
  const [actual, expected] = await Promise.all(
    [native, original].map((c) => c.get(path, headers).expect(200)),
  );
  expect(actual.body).toEqual(expected.body);
  expect(actual.headers.etag).toBe(expected.headers.etag);
  return actual.body;
}
