import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { apiOrigin as API, atApp, serverEnv } from './origins.js';
import { OIDC } from '../support/env.js';

/**
 * Cowork 08c: the active turn shows a compact, timestamped gauge of its observed context and cost
 * with an expandable per-route breakdown. The scripted route has no declared context limit, so no
 * percentage is shown; its charge is labelled as settled on a free route. A reload shows the same
 * observation (the API's snapshot agrees with the ledger). Real stack: Keycloak sign-in through
 * the UI and BFF, the API, and the real private worker binary serving the TEST-ONLY scripted
 * route (`AICOS_PRIVATE_POOL_TEST_MODEL`, accepted only under NODE_ENV=test): the hosted worker
 * has no `test` provider, so the employee runs on that private pool.
 */
const run = Date.now().toString(36);
let worker: ChildProcess | undefined;
let dir = '';

test.afterAll(async () => {
  worker?.kill('SIGTERM');
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function token(username = 'alice@alpha.test') {
  const res = await fetch(OIDC.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: OIDC.testClientId,
      username,
      password: OIDC.password,
      scope: 'openid',
    }),
  });
  expect(res.ok).toBe(true);
  return ((await res.json()) as { access_token: string }).access_token;
}

test('the active turn shows its observed context and cost', async ({ page }) => {
  test.setTimeout(180_000);
  const bearer = await token();
  let tenant = '';
  const call = async <T = { id: string; version: number }>(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; json: T }> => {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...(tenant ? { 'X-Tenant-Id': tenant } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json().catch(() => null)) as T };
  };
  tenant = (await call('POST', '/v1/tenants', { slug: `usg-${run}`, name: `Usage ${run}` })).json
    .id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).json.id;
  const project = (
    await call('POST', `/v1/companies/${company}/projects`, { slug: 'commerce', name: 'Commerce' })
  ).json.id;
  await call(
    'PUT',
    `/v1/companies/${company}/execution-policy`,
    {
      allowedTools: ['task_details'],
      allowedModelRoutes: ['test:scripted'],
      maxSteps: 3,
      maxToolCalls: 2,
      maxTotalTokens: 50_000,
      maxDurationSeconds: 120,
      maxCostMicros: 2_000_000,
    },
    { 'If-Match': '"0"' },
  );
  const pool = (
    await call<{ id: string; token: string }>('POST', `/v1/companies/${company}/worker-pools`, {
      name: 'Workstation',
    })
  ).json;
  dir = await mkdtemp(join(tmpdir(), 'aicos-e2e-usage-'));
  worker = spawn(
    serverEnv.AICOS_PRIVATE_WORKER_BIN ?? resolve('apps/worker/dist/aicos-private-worker'),
    [],
    {
      env: {
        PATH: serverEnv.PATH ?? process.env.PATH,
        HOME: serverEnv.HOME ?? process.env.HOME,
        TMPDIR: dir,
        NODE_ENV: 'test',
        AICOS_API_URL: API,
        PRIVATE_POOL_TOKEN: pool.token,
        PRIVATE_POOL_STATE_DIR: join(dir, 'state'),
        AICOS_PRIVATE_POOL_TEST_MODEL: 'scripted:Exported last month’s orders.',
        POOL_CONCURRENCY: '1',
        HEARTBEAT_INTERVAL_SECONDS: '5',
        WORKER_HEALTH_PORT: String(20000 + Math.floor(Math.random() * 20000)),
      },
      stdio: 'ignore',
    },
  );
  await expect
    .poll(
      async () =>
        (await call<{ online: boolean }>('GET', `/v1/worker-pools/${pool.id}`)).json.online,
      {
        timeout: 30_000,
      },
    )
    .toBe(true);
  const agent = (
    await call('POST', `/v1/companies/${company}/agents`, {
      slug: 'builder',
      name: 'Builder',
      roleTitle: 'Engineer',
      instructions: 'Build it.',
      allowedTools: ['task_details'],
      modelRoutes: ['test:scripted'],
      workerPoolId: pool.id,
    })
  ).json.id;
  const task = (
    await call('POST', `/v1/projects/${project}/tasks`, {
      title: 'Export orders',
      description: 'Do it.',
    })
  ).json;
  await call(
    'POST',
    `/v1/tasks/${task.id}/transitions`,
    { to: 'ready', reason: 'go' },
    { 'If-Match': `"${task.version}"` },
  );
  const session = (
    await call<{ session: { id: string } }>('POST', `/v1/projects/${project}/cowork-sessions`, {
      title: 'Export work',
      clientSessionId: randomUUID(),
    })
  ).json.session.id;
  const command = { name: 'run', taskId: task.id, agentId: agent };
  const review = (
    await call<{ sessionRevision: number; effectDigest: string }>(
      'POST',
      `/v1/cowork-sessions/${session}/turns/preview`,
      { command },
    )
  ).json;
  const created = await call<{ turn: { id: string; runId: string } }>(
    'POST',
    `/v1/cowork-sessions/${session}/turns`,
    {
      clientSendId: randomUUID(),
      expectedRevision: review.sessionRevision,
      body: 'Export last month’s orders.',
      command,
      effectDigest: review.effectDigest,
    },
  );
  expect(created.status).toBe(201);
  const turn = created.json.turn.id;

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);
  await page.goto(`/t/${tenant}/c/${company}/cowork/sessions/${session}`);

  const gauge = page.getByRole('region', { name: 'Context and cost of the latest run' });
  await expect(gauge).toBeVisible();
  // Once the run has settled a call: context without an invented percentage, a labelled charge.
  await expect(gauge.getByText(/no context limit is declared for this route/)).toBeVisible({
    timeout: 90_000,
  });
  await expect(gauge.getByText('Settled:')).toBeVisible();
  await expect(gauge.getByText('Estimate:')).toBeVisible();
  await expect(gauge.locator('meter')).toHaveCount(0);
  await expect(gauge.getByText(/As of/)).toBeVisible();

  // The breakdown opens from the keyboard and names the route that served each call.
  const summary = gauge.getByText(/Routes per call/);
  await summary.focus();
  await page.keyboard.press('Enter');
  const table = gauge.getByRole('table');
  await expect(table).toBeVisible();
  await expect(table.getByText('test:scripted').first()).toBeVisible();

  // What the gauge shows is the API's snapshot; once the turn ended, a reload shows the same one.
  await expect
    .poll(
      async () =>
        (
          await call<{ turnState: string }>(
            'GET',
            `/v1/cowork-sessions/${session}/turns/${turn}/usage`,
          )
        ).json.turnState,
      { timeout: 90_000 },
    )
    .toBe('completed');
  const usage = (
    await call<{ watermark: string; observedAt: string }>(
      'GET',
      `/v1/cowork-sessions/${session}/turns/${turn}/usage`,
    )
  ).json;
  await page.reload();
  await expect(gauge.getByText(/no context limit is declared/)).toBeVisible();
  const again = (
    await call<{ watermark: string }>('GET', `/v1/cowork-sessions/${session}/turns/${turn}/usage`)
  ).json;
  expect(again.watermark).toBe(usage.watermark);

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({
      path: `test-results/cowork-session-usage-${width}.png`,
      fullPage: true,
    });
  }
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations).toEqual([]);
});
