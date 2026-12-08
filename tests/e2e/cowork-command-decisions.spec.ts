import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
// Playwright does not resolve workspace packages from tests/; use the built package directly.
import { signEnvelope } from '../../packages/agent-runtime/dist/index.js';
import { apiOrigin as API, atApp, serverEnv } from './origins.js';
import { OIDC } from '../support/env.js';

/**
 * Cowork 14e (ADR-0243): a turn's question, permission and command cards are restored on reload
 * and say exactly what the records say. The run's side is driven through the API with a run
 * envelope signed by the deployment's key (WORKER_ENVELOPE_KEY), as the backend does.
 *
 * The local e2e worker answers the scripted route at once, so the turn usually ends before a
 * person can decide; the journey therefore asserts what is shown either way: a live request
 * offers keyboard-reachable decisions, an ended turn shows "Closed" and never offers a decision
 * or a stop. Deciding, races and stops against a live turn are covered by the db suites
 * (tests/integration|security/cowork-command-decisions.api.test.ts).
 */
const run = Date.now().toString(36);
// The servers read it from .env (serverEnv); the test process does not load .env itself.
const envelopeKey = serverEnv.WORKER_ENVELOPE_KEY ?? '';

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

test('a turn’s questions, permissions and commands are restored and labelled', async ({ page }) => {
  test.skip(!envelopeKey, 'WORKER_ENVELOPE_KEY is not configured for this stack');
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
  tenant = (await call('POST', '/v1/tenants', { slug: `dec-${run}`, name: `Decisions ${run}` }))
    .json.id;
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
  const agent = (
    await call('POST', `/v1/companies/${company}/agents`, {
      slug: 'builder',
      name: 'Builder',
      roleTitle: 'Engineer',
      instructions: 'Build it.',
      allowedTools: ['task_details'],
      modelRoutes: ['test:scripted'],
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
  const { id: turn, runId } = created.json.turn;
  const runCall = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${API}/v1/agent-runs/${runId}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${signEnvelope({ tenantId: tenant, runId, exp: Math.floor(Date.now() / 1000) + 120 }, envelopeKey)}`,
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as { id: string; code?: string } };
  };
  // The run asks and registers immediately; if it already ended, the API refuses with the fence.
  const asked = await runCall('POST', '/session-decisions', {
    clientRequestId: randomUUID(),
    kind: 'question',
    expiresInSeconds: 600,
    prompt: 'Which month should be exported?',
    mode: 'single',
    options: [
      { id: 'nov', label: 'November' },
      { id: 'oct', label: 'October' },
    ],
  });
  const registered = await runCall('POST', '/session-commands', {
    clientRequestId: randomUUID(),
    instanceId: 'pid-100',
    generation: 1,
    name: 'export-orders',
    stopSupported: false,
  });
  test.skip(
    asked.status !== 201 || registered.status !== 201,
    `the run ended before it could ask (${asked.json.code ?? asked.status})`,
  );

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);
  await page.goto(`/t/${tenant}/c/${company}/cowork/sessions/${session}`);

  const cards = page.getByRole('region', { name: 'Questions, permissions and commands' });
  await expect(cards).toBeVisible({ timeout: 30_000 });
  await expect(cards.getByText('Which month should be exported?')).toBeVisible();
  const cmd = cards.getByRole('heading', { name: /Command export-orders/ });
  await expect(cmd).toBeVisible();
  // No stop is offered where the backend advertised none.
  await expect(cards.getByRole('button', { name: /Stop export-orders/ })).toHaveCount(0);
  await expect(
    cards.getByText('This backend does not offer a stop for this command.'),
  ).toBeVisible();

  const state = (
    await call<{ turnState: string }>(
      'GET',
      `/v1/cowork-sessions/${session}/turns/${turn}/decisions`,
    )
  ).json.turnState;
  if (state === 'queued' || state === 'running') {
    // Keyboard only: choose an option and send.
    await cards.getByRole('radio', { name: 'November' }).focus();
    await page.keyboard.press('Space');
    await cards.getByRole('button', { name: 'Send answer' }).focus();
    await page.keyboard.press('Enter');
    await expect(cards.getByText('Answer:')).toBeVisible();
  } else {
    await expect(cards.getByText('Closed: the turn ended without a decision')).toBeVisible();
    await expect(cards.getByRole('button', { name: 'Send answer' })).toHaveCount(0);
  }

  // The run reports its command's exit; a reload shows the actual receipt.
  await runCall('POST', `/session-commands/${registered.json.id}/receipts`, {
    generation: 1,
    kind: 'exited',
    exitCode: 0,
  });
  await page.reload();
  await expect(cards.getByText('Exited with code 0')).toBeVisible({ timeout: 30_000 });

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({
      path: `test-results/cowork-command-decisions-${width}.png`,
      fullPage: true,
    });
  }
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations).toEqual([]);
});
