import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { apiOrigin as API, atApp } from './origins.js';
import { OIDC } from '../support/env.js';
import { startMcpServer, type TestMcpServer } from '../support/mcp-server.js';

/**
 * Cowork 07b — MCP access (BATCH2.md §07b). Real stack: Keycloak sign-in through the UI and BFF,
 * the API and a real MCP server on loopback (the stack must run with
 * ALLOW_LOOPBACK_INTEGRATION_TARGETS=true; otherwise discovery fails and the test says so).
 * Opens one employee × server cell, reviews a one-cell change and saves it; then a teammate
 * changes the employee meanwhile, the save comes back stale and the unsaved selection is kept for
 * a second review against the current state.
 */
const run = Date.now().toString(36);
let mcp: TestMcpServer;

test.beforeAll(async () => {
  mcp = await startMcpServer([
    { name: 'search', description: 'Search the docs', run: () => ({ text: 'ok' }) },
    { name: 'create_ticket', description: 'Create a ticket', run: () => ({ text: 'created' }) },
  ]);
});
test.afterAll(async () => {
  await mcp?.close();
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

test('reviews and saves one cell, and keeps an unsaved selection after a stale answer', async ({
  page,
}) => {
  const bearer = await token();
  let tenant = '';
  const call = async <T = { id: string; version: number; status?: string }>(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<T> => {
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
    const json = (await res.json().catch(() => null)) as T;
    expect(res.ok, `${method} ${path}: ${res.status} ${JSON.stringify(json)}`).toBe(true);
    return json;
  };
  tenant = (await call('POST', '/v1/tenants', { slug: `mcp-${run}`, name: `MCP ${run}` })).id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;
  const conn = await call('POST', `/v1/companies/${company}/connections`, {
    provider: 'mcp',
    alias: 'docs',
    displayName: 'Docs',
    config: { endpointUrl: mcp.url },
    allowPrivateNetwork: true,
  });
  const verified = await call('POST', `/v1/connections/${conn.id}/verify`, {});
  test.skip(
    verified.status !== 'active',
    'The stack does not allow loopback MCP targets (ALLOW_LOOPBACK_INTEGRATION_TARGETS).',
  );
  const ada = await call('POST', `/v1/companies/${company}/agents`, {
    slug: 'ada',
    name: 'Ada',
    roleTitle: 'Analyst',
    instructions: 'Answer briefly.',
    allowedTools: ['task_details'],
    modelRoutes: ['ollama:qwen3:4b'],
  });

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/t/${tenant}/c/${company}/integrations/mcp`);
  await expect(page.getByRole('heading', { level: 1, name: 'MCP access' })).toBeVisible();
  // The connection's badge (the grid's column subtitle repeats the words).
  await expect(page.locator('[data-slot="badge"]', { hasText: 'Tools discovered' })).toBeVisible();

  // One cell: Ada × Docs.
  await page.getByRole('link', { name: /^Ada, Docs: No tools/ }).click();
  await expect(page.getByRole('heading', { name: 'Ada on Docs' })).toBeVisible();
  const search = page.getByRole('checkbox', { name: /Ada, Docs: search/ });
  await search.check();
  await page.getByRole('button', { name: /Review 1 change/ }).click();
  await expect(page.getByText(/Add\s+search/)).toBeVisible();
  await page.getByRole('button', { name: 'Save grant' }).click();
  await expect(page.getByText(/Saved\. Ada now holds 1 tool/)).toBeVisible();
  await expect(page.getByRole('link', { name: /^Ada, Docs: 1 granted/ })).toBeVisible();

  // Draft a second change, then a teammate edits Ada before it is saved.
  await page.getByRole('checkbox', { name: /Ada, Docs: create_ticket/ }).check();
  const current = await call<{ version: number }>('GET', `/v1/agents/${ada.id}`);
  await call(
    'PATCH',
    `/v1/agents/${ada.id}`,
    { roleTitle: 'Senior analyst' },
    {
      'If-Match': `"${current.version}"`,
    },
  );
  await page.getByRole('button', { name: /Review 1 change/ }).click();
  await page.getByRole('button', { name: 'Save grant' }).click();
  await expect(
    page.getByRole('alert').filter({ hasText: /employee changed since you reviewed/ }),
  ).toBeVisible();
  // The unsaved selection is still there, reviewed again against the current version.
  await expect(page.getByRole('checkbox', { name: /Ada, Docs: create_ticket/ })).toBeChecked();
  await page.getByRole('button', { name: /Review 1 change/ }).click();
  await page.getByRole('button', { name: 'Save grant' }).click();
  await expect(page.getByText(/Saved\. Ada now holds 2 tool/)).toBeVisible();

  const a11y = await new AxeBuilder({ page }).include('main').analyze();
  expect(a11y.violations).toEqual([]);

  // Phone: choose the employee and server first, then native checkboxes.
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto(`/t/${tenant}/c/${company}/integrations/mcp`);
  await page.getByLabel('Employee', { exact: true }).selectOption({ label: 'Ada, Senior analyst' });
  await page.getByRole('button', { name: 'Show tools' }).click();
  await expect(page.getByRole('checkbox', { name: /Ada, Docs: search/ })).toBeChecked();
});
