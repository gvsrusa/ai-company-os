import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { apiOrigin as API, atApp } from './origins.js';
import { OIDC } from '../support/env.js';

/**
 * Cowork 15b (ADR-0221) — a person opens their run's admission request from the run page,
 * keyboard only, sees when it was requested, admitted and started as separate facts, and the
 * request detail beside the company's queue in Operations. Another company's request id is not
 * found. Real stack: Keycloak sign-in through the UI and BFF, the API.
 */
const run = Date.now().toString(36);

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

test('a person inspects their run’s admission request', async ({ page }) => {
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
  tenant = (await call('POST', '/v1/tenants', { slug: `adm-${run}`, name: `Adm ${run}` })).json.id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).json.id;
  const other = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'other', name: 'Other' })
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
  const runId = (await call('POST', `/v1/tasks/${task.id}/runs`, { agentId: agent })).json.id;
  const status = await call<{ request: { requestId: string } | null }>(
    'GET',
    `/v1/agent-runs/${runId}/admission`,
  );
  expect(status.status).toBe(200);
  const requestId = status.json.request!.requestId;

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);

  // From the visible run, keyboard only.
  await page.goto(`/t/${tenant}/run/${runId}`);
  const section = page.getByRole('region', { name: 'Admission' });
  await expect(section.getByText('Requested')).toBeVisible();
  await expect(section.getByText('Started')).toBeVisible();
  const link = section.getByRole('link', { name: 'Admission request details' });
  await link.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/operations/admission/${company}/${requestId}$`));
  await expect(page.getByRole('heading', { level: 1, name: 'Export orders' })).toBeVisible();
  for (const label of ['Requested', 'Entered the queue', 'Last decided']) {
    await expect(page.getByText(label, { exact: true })).toBeVisible();
  }
  await expect(page.getByText('Spend envelope')).toBeVisible();
  // No shared queue rank or inferred estimate is shown.
  await expect(page.getByText(/position|estimate|of \d+ in line/i)).toHaveCount(0);

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Export orders' })).toBeVisible();
    await page.screenshot({
      path: `test-results/cowork-admission-status-${width}.png`,
      fullPage: true,
    });
  }
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations).toEqual([]);

  // Refresh re-reads the same durable request.
  await page.getByRole('link', { name: 'Refresh' }).click();
  await expect(page).toHaveURL(new RegExp(`/operations/admission/${company}/${requestId}$`));

  // The same request id under another company of the tenant is not found.
  const res = await page.goto(`/t/${tenant}/operations/admission/${other}/${requestId}`);
  expect(res?.status()).toBe(404);
});
