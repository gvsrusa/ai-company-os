import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { apiOrigin as API, atApp } from './origins.js';
import { OIDC } from '../support/env.js';
import { startOAuthMcpServer, type OAuthMcpServer } from '../support/mcp-oauth-server.js';

/**
 * Cowork 07c — MCP intake (BATCH3.md §07c, ADR-0224). Real stack: Keycloak sign-in, BFF, API and a
 * controlled loopback OAuth + MCP server (the stack must run with
 * ALLOW_LOOPBACK_INTEGRATION_TARGETS=true and MCP_OAUTH_REDIRECT_ORIGINS including the web origin).
 * Pastes three definitions, reviews one importable and two skipped with reasons, creates the
 * connection, authorizes it (the consent screen is the test server's approval), tests the
 * transport and revokes.
 */
const run = Date.now().toString(36);
let mcp: OAuthMcpServer;

test.beforeAll(async () => {
  mcp = await startOAuthMcpServer();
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

test('reviews pasted definitions, creates one connection, authorizes, tests and revokes it', async ({
  page,
}) => {
  const bearer = await token();
  let tenant = '';
  const call = async <T = { id: string }>(method: string, path: string, body?: unknown) => {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...(tenant ? { 'X-Tenant-Id': tenant } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await res.json().catch(() => null)) as T;
    expect(res.ok, `${method} ${path}: ${res.status} ${JSON.stringify(json)}`).toBe(true);
    return json;
  };
  tenant = (await call('POST', '/v1/tenants', { slug: `intake-${run}`, name: `Intake ${run}` })).id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/t/${tenant}/c/${company}/integrations/mcp/intake`);
  await expect(page.getByRole('heading', { level: 1, name: 'Import MCP servers' })).toBeVisible();
  await expect(page.getByText(/No private worker installation is enrolled/)).toBeVisible();

  await page.getByLabel('Server definitions').fill(
    JSON.stringify({
      mcpServers: {
        docs: { type: 'http', url: mcp.url },
        shell: { command: 'npx', args: ['-y', 'server'] },
        keyed: { type: 'http', url: `${mcp.url}?api_key=abc` },
      },
    }),
  );
  await page.getByRole('button', { name: 'Preview manifest' }).click();
  const manifest = page.getByRole('region', { name: 'Manifest preview', exact: true });
  await expect(manifest.getByRole('row', { name: /docs.*Imports/ })).toBeVisible();
  await expect(manifest.getByRole('row', { name: /shell.*Skipped/ })).toBeVisible();
  await expect(manifest.getByRole('row', { name: /keyed.*Skipped/ })).toBeVisible();
  await expect(manifest).not.toContainText('abc');

  await page.getByRole('button', { name: 'Create connections' }).click();
  await expect(page.getByText(/Created 1 connection/)).toBeVisible();
  await expect(page.getByText(/Not tested yet/)).toBeVisible();

  // The authorization server "approves" by redirecting to the web callback.
  await page.route(`${mcp.base}/authorize**`, async (route) => {
    const url = route.request().url();
    const { code, state, iss } = mcp.approve(url);
    const redirect = new URL(new URL(url).searchParams.get('redirect_uri') ?? '');
    redirect.search = new URLSearchParams({ code, state, iss }).toString();
    await route.fulfill({ status: 302, headers: { location: redirect.toString() } });
  });
  await page.getByLabel('OAuth client ID').fill('aicos-e2e');
  await page.getByRole('button', { name: 'Authorize…' }).click();
  await expect(page.getByText(/^Authorized\. Test the transport/)).toBeVisible();
  await expect(page).toHaveURL(/oauth=granted#conn-/);

  await page.getByRole('button', { name: 'Test transport' }).click();
  await expect(page.getByText(/listed 1 tool/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Review grants on MCP access' })).toBeVisible();

  const a11y = await new AxeBuilder({ page }).include('main').analyze();
  expect(a11y.violations).toEqual([]);

  await page.getByRole('button', { name: 'Revoke authorization' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke' }).click();
  await expect(page.getByText(/Local credentials were invalidated/)).toBeVisible();
  expect(mcp.revoked.length).toBeGreaterThan(0);

  // Phone width keeps the page usable.
  await page.setViewportSize({ width: 375, height: 800 });
  await expect(page.getByRole('heading', { level: 1, name: 'Import MCP servers' })).toBeVisible();
});
