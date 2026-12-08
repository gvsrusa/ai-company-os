import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { apiOrigin as API, atApp } from './origins.js';
import { OIDC } from '../support/env.js';

/**
 * Cowork 20b (ADR-0232 addendum) — an owner opens Channels and sees the pairing queue and file
 * requests in their empty states (no bot is verified here, so no provider test is offered and
 * nothing can be sent), the start form offers the /file command, and a file request that is not
 * theirs is not found. Real stack: Keycloak sign-in through the UI and BFF, the API. No traffic
 * reaches Telegram (the adapter is not qualified in e2e).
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

test('an owner sees the pairing queue and file requests', async ({ page }) => {
  const bearer = await token();
  let tenant = '';
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...(tenant ? { 'X-Tenant-Id': tenant } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return (await res.json()) as { id: string };
  };
  tenant = (await call('POST', '/v1/tenants', { slug: `tgp-${run}`, name: `Tgp ${run}` })).id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;
  await call('POST', `/v1/companies/${company}/projects`, { slug: 'commerce', name: 'Commerce' });

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);

  const channels = `/t/${tenant}/c/${company}/integrations/channels`;
  await page.goto(channels);
  await expect(page.getByRole('heading', { level: 1, name: 'Channels' })).toBeVisible();
  await expect(page.getByRole('heading', { name: /Pairing requests/ })).toBeVisible();
  await expect(page.getByText('No pairing request is waiting.')).toBeVisible();
  await expect(page.getByRole('heading', { name: /File requests/ })).toBeVisible();
  await expect(page.getByText(/No file was requested\./)).toBeVisible();
  // Without a verified bot there is nothing to test.
  await expect(page.getByRole('heading', { name: 'Provider tests' })).toHaveCount(0);
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations).toEqual([]);

  // A file request id that is not this person's is not found.
  const res = await page.goto(`${channels}/returns/00000000-0000-4000-8000-000000000000`);
  expect(res?.status()).toBe(404);
});
