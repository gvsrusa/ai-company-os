import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test as base, type Page } from '@playwright/test';
import { apiOrigin, serverEnv } from './origins.js';

export const privatePool = 'Local Rust worker';

async function freePort() {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('Missing private worker port');
  await new Promise<void>((resolve, reject) =>
    listener.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

function workerEnv() {
  return Object.fromEntries(
    [
      'PATH',
      'TMPDIR',
      'HOME',
      'DOCKER_HOST',
      'DOCKER_CONTEXT',
      'OLLAMA_URL',
      'NODE_EXTRA_CA_CERTS',
      'NODE_USE_ENV_PROXY',
      'SSL_CERT_FILE',
      'http_proxy',
      'https_proxy',
      'no_proxy',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'NO_PROXY',
      'AICOS_SANDBOX_BIN',
      'GITHUB_TOKEN',
      'SHARED_SECRET_REFS',
    ].flatMap((key) => (serverEnv[key] ? [[key, serverEnv[key]]] : [])),
  );
}

export const test = base.extend<{
  startPrivateWorker: (page: Page, companyUrl: string) => Promise<void>;
}>({
  // Playwright reads the destructured parameter to discover fixture dependencies.
  // eslint-disable-next-line no-empty-pattern
  startPrivateWorker: async ({}, use) => {
    let child: ChildProcess | undefined;
    let state: string | undefined;
    let exited: Promise<void> | undefined;
    try {
      await use(async (page, companyUrl) => {
        await page.goto(`${companyUrl}/worker-pools`);
        await page.getByRole('button', { name: 'New worker pool' }).click();
        const form = page.getByRole('dialog', { name: 'New worker pool' });
        await form.getByLabel('Pool name').fill(privatePool);
        await form.getByRole('button', { name: 'Create pool' }).click();
        const tokenField = form.getByLabel(`Pool token for ${privatePool}`);
        await expect(tokenField).toHaveValue(/^aicos_pool_/);
        const token = await tokenField.inputValue();

        state = await mkdtemp(join(tmpdir(), 'aicos-e2e-private-'));
        const port = await freePort();
        child = spawn(
          serverEnv.AICOS_PRIVATE_WORKER_BIN ?? resolve('apps/worker/dist/aicos-private-worker'),
          [],
          {
            env: {
              ...workerEnv(),
              NODE_ENV: 'test',
              AICOS_API_URL: apiOrigin,
              PRIVATE_POOL_TOKEN: token,
              PRIVATE_POOL_STATE_DIR: state,
              PRIVATE_POOL_MAX_OUTPUT_TOKENS: '4096',
              POOL_CONCURRENCY: '1',
              HEARTBEAT_INTERVAL_SECONDS: '5',
              WORKER_HEALTH_PORT: String(port),
            },
            stdio: ['ignore', 'ignore', 'pipe'],
          },
        );
        let error = '';
        child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
          error = (error + chunk.replaceAll(token, '[redacted]')).slice(-2_000);
        });
        exited = new Promise((resolve) => {
          child?.once('exit', () => resolve());
          child?.once('error', (problem) => {
            error = problem.message;
            resolve();
          });
        });
        await Promise.race([
          exited.then(() => {
            throw new Error(`Private Rust worker exited during startup. ${error}`);
          }),
          expect
            .poll(
              () =>
                fetch(`http://127.0.0.1:${port}/health/live`, {
                  signal: AbortSignal.timeout(500),
                }).then(
                  (r) => r.ok,
                  () => false,
                ),
              { timeout: 15_000, message: 'Private Rust worker became ready' },
            )
            .toBe(true),
        ]);
        await page.reload();
        await expect(page.getByRole('row', { name: new RegExp(privatePool) })).toContainText(
          'Online',
        );
      });
    } finally {
      if (child && child.exitCode === null && child.pid !== undefined) {
        child.kill('SIGTERM');
        const force = setTimeout(() => child?.kill('SIGKILL'), 7_000);
        await exited;
        clearTimeout(force);
      }
      if (state) await rm(state, { recursive: true, force: true });
    }
  },
});
