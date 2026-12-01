import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { expect } from 'vitest';
import { client, tokenFor, type TestUser, type ApiClient } from './api.js';
import type { TestDatabase } from './db.js';
import { OIDC, TEST_ENVELOPE_KEY } from './env.js';

export function nativeTestEnv(databaseUrl: string, env: Record<string, string> = {}) {
  return {
    ...process.env,
    API_PORT: '0',
    AICOS_BACKGROUND_JOBS: 'false',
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
  };
}

const exec = promisify(execFile);
export async function runNativeJob(
  databaseUrl: string,
  job: string | readonly string[],
  env: Record<string, string> = {},
): Promise<Record<string, number>> {
  const binary = process.env.AICOS_API_BIN;
  const argv = typeof job === 'string' ? [job] : [...job];
  const args = binary ? argv : ['run', '--quiet', '--locked', '--bin', 'aicos-api', '--', ...argv];
  const { stdout } = await exec(binary || 'cargo', args, { env: nativeTestEnv(databaseUrl, env) });
  return JSON.parse(stdout.trim());
}

export async function startNative(
  databaseUrl: string,
  env: Record<string, string> = {},
  onOutput?: (line: string) => void,
) {
  const binary = process.env.AICOS_API_BIN;
  const child = spawn(
    binary || 'cargo',
    binary ? [] : ['run', '--quiet', '--locked', '--bin', 'aicos-api'],
    {
      stdio: ['ignore', 'pipe', onOutput ? 'pipe' : 'inherit'],
      env: nativeTestEnv(databaseUrl, env),
    },
  );
  if (onOutput) child.stderr?.on('data', (chunk) => onOutput(String(chunk)));
  await once(child, 'spawn');
  let output = '';
  for await (const chunk of child.stdout!.iterator({ destroyOnReturn: false })) {
    onOutput?.(String(chunk));
    output += String(chunk);
    const port = /listening on 127\.0\.0\.1:(\d+)\n/.exec(output)?.[1];
    const ops = /management on 127\.0\.0\.1:(\d+)\n/.exec(output)?.[1];
    if (port && ops) {
      child.stdout!.on('data', (data) => onOutput?.(String(data)));
      return {
        child,
        publicUrl: 'http://127.0.0.1:' + port,
        managementUrl: 'http://127.0.0.1:' + ops,
      };
    }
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

/** HTTP-only test fixture. All requests, including setup, enter the same Rust listener. */
export async function startRustApi(
  db: TestDatabase,
  opts: {
    tenantCreateLimit?: number;
    taskQueue?: string;
    env?: Record<string, string>;
    onOutput?: (line: string) => void;
  } = {},
) {
  const settings = {
    NODE_ENV: 'test',
    TENANT_CREATE_LIMIT_PER_MIN: String(opts.tenantCreateLimit ?? 100),
    TEMPORAL_TASK_QUEUE: opts.taskQueue ?? 'agent-runs-unused-in-test',
    ...opts.env,
  };
  let instance = await startNative(db.runtimeUrl, settings, opts.onOutput);
  const { publicUrl, managementUrl } = instance;
  return {
    server: publicUrl,
    managementUrl,
    nativeEnv: opts.env ?? {},
    anon: client(publicUrl),
    async as(user: TestUser) {
      await tokenFor(user);
      return client(publicUrl, user);
    },
    /** Reload process credentials without changing the URL used by existing workers or clients. */
    async restart() {
      await stopNative(instance.child);
      instance = await startNative(
        db.runtimeUrl,
        {
          ...settings,
          API_PORT: new URL(publicUrl).port,
          MGMT_PORT: new URL(managementUrl).port,
        },
        opts.onOutput,
      );
    },
    close: () => stopNative(instance.child),
  };
}
export type RustTestApi = Awaited<ReturnType<typeof startRustApi>>;
