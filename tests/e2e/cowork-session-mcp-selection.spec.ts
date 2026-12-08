import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { apiOrigin as API, atApp } from './origins.js';
import { OIDC } from '../support/env.js';
import { startMcpServer, type TestMcpServer } from '../support/mcp-server.js';

/**
 * Cowork 07d (ADR-0224 addendum): from a session, a person narrows the MCP tools one employee can
 * use here, sees a concurrent change come back stale with the draft kept, then ends the session's
 * MCP configuration and reads its cleanup receipt. Real stack: Keycloak sign-in through the UI
 * and BFF, the API and a real MCP server on loopback (the stack must run with
 * ALLOW_LOOPBACK_INTEGRATION_TARGETS=true; otherwise discovery fails and the test says so).
 */
const run = Date.now().toString(36);
let mcp: TestMcpServer;

test.beforeAll(async () => {
  mcp = await startMcpServer([
    { name: 'search', description: 'Search the docs', run: () => ({ text: 'ok' }) },
    { name: 'fetch', description: 'Fetch a page', run: () => ({ text: 'page' }) },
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

test('narrows one session’s MCP tools, survives a stale save and ends them', async ({ page }) => {
  test.setTimeout(180_000);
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
  tenant = (await call('POST', '/v1/tenants', { slug: `smcp-${run}`, name: `Tools ${run}` })).id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;
  const project = (
    await call('POST', `/v1/companies/${company}/projects`, { slug: 'research', name: 'Research' })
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
  await call(
    'PUT',
    `/v1/companies/${company}/execution-policy`,
    {
      allowedTools: ['task_details', 'mcp:docs:search', 'mcp:docs:fetch'],
      allowedModelRoutes: ['test:scripted'],
      maxSteps: 3,
      maxToolCalls: 2,
      maxTotalTokens: 50_000,
      maxDurationSeconds: 120,
      maxCostMicros: 2_000_000,
    },
    { 'If-Match': '"0"' },
  );
  const ada = await call('POST', `/v1/companies/${company}/agents`, {
    slug: 'ada',
    name: 'Ada',
    roleTitle: 'Researcher',
    instructions: 'Use the tools you are given.',
    allowedTools: ['task_details'],
    modelRoutes: ['test:scripted'],
  });
  const grant = await call<{
    version: number;
    basis: { policyVersion: number; discoveryDigest: string };
  }>('GET', `/v1/agents/${ada.id}/mcp-grants/${conn.id}`);
  await call(
    'PUT',
    `/v1/agents/${ada.id}/mcp-grants/${conn.id}`,
    {
      tools: ['search', 'fetch'],
      // The reviewed basis is the policy version and discovery digest; the view's other
      // basis fields are read-only context and the strict contract rejects them.
      basis: {
        policyVersion: grant.basis.policyVersion,
        discoveryDigest: grant.basis.discoveryDigest,
      },
    },
    { 'If-Match': `"${grant.version}"` },
  );
  const session = (
    await call<{ session: { id: string } }>('POST', `/v1/projects/${project}/cowork-sessions`, {
      title: 'Docs research',
      clientSessionId: randomUUID(),
    })
  ).session.id;

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/t/${tenant}/c/${company}/cowork/sessions/${session}`);

  const tools = page.getByRole('region', { name: 'Tools for this session' });
  await expect(tools.getByLabel('AI employee')).toHaveValue(ada.id);
  // Inherited: both granted tools are available; the boxes follow the grant.
  await expect(tools.getByRole('checkbox', { name: 'search' })).toBeChecked();
  await expect(tools.getByRole('checkbox', { name: 'search' })).toBeDisabled();
  await expect(tools.getByText('Available')).toHaveCount(2);
  await expect(tools.getByText('Incompatible')).toBeVisible();

  // Keyboard only: choose explicit, keep search, save.
  await tools.getByRole('radio', { name: /Only the tools ticked below/ }).focus();
  await page.keyboard.press('Space');
  await tools.getByRole('checkbox', { name: 'search' }).focus();
  await page.keyboard.press('Space');
  await expect(tools.getByText(/After saving: 1 MCP tool/)).toBeVisible();
  await tools.getByRole('button', { name: 'Save tools for this session' }).click();
  // The save is announced once through the live region; its visible twin is aria-hidden.
  await expect(
    tools.getByRole('status').filter({ hasText: /Saved\. 1 MCP tool\(s\) are available to Ada/ }),
  ).toHaveCount(1);
  await expect(tools.getByText('Not selected for this session.')).toBeVisible();
  await expect(tools.getByText('Applied')).toBeVisible();

  // A teammate narrows meanwhile; the stale save keeps the draft and shows what holds now.
  await tools.getByRole('checkbox', { name: 'fetch' }).check();
  const now = await call<{ version: number; basis: unknown }>(
    'GET',
    `/v1/cowork-sessions/${session}/mcp-selection/${ada.id}`,
  );
  await call(
    'PUT',
    `/v1/cowork-sessions/${session}/mcp-selection/${ada.id}`,
    { mode: 'explicit', tools: [], basis: now.basis },
    { 'If-Match': `"${now.version}"` },
  );
  await tools.getByRole('button', { name: 'Save tools for this session' }).click();
  await expect(
    tools.getByRole('alert').filter({ hasText: /changed this session’s tools since you looked/ }),
  ).toBeVisible();
  await expect(tools.getByRole('checkbox', { name: 'fetch' })).toBeChecked();

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({
      path: `test-results/cowork-session-mcp-selection-${width}.png`,
      fullPage: true,
    });
  }

  // End: an explicit confirmation, then the receipt distinguishes denial from removal.
  await tools.getByRole('button', { name: 'End MCP tools for this session…' }).click();
  await tools.getByRole('button', { name: 'End MCP tools now' }).click();
  const receipt = tools.getByRole('region', { name: 'Cleanup receipt' });
  await expect(receipt.getByText(/new calls denied/).first()).toBeVisible();
  await expect(
    receipt.getByText(/No remote configuration existed to remove/).first(),
  ).toBeVisible();
  await expect(tools.getByText(/New MCP calls from its runs are denied/)).toBeVisible();
  await expect(tools.getByRole('button', { name: 'Save tools for this session' })).toHaveCount(0);

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({
      path: `test-results/cowork-session-mcp-selection-ended-${width}.png`,
      fullPage: true,
    });
  }
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations).toEqual([]);
});
