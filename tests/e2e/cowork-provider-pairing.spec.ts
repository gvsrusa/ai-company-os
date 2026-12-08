import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { apiOrigin as API, atApp } from './origins.js';
import { OIDC } from '../support/env.js';

/**
 * Slice 21 follow-up — an owner reaches the other channel providers from the Channels page, opens
 * Slack and finds the pairing and connected-conversation sections: with no verified account,
 * pairing explains it opens after verification and nothing is connected. Real stack: Keycloak
 * sign-in through the UI and BFF, the API. No provider is contacted (no adapter is qualified in
 * e2e, so no code can be claimed here; claim and approval are covered by the API suites).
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

test('an owner finds provider pairing from the Channels page', async ({ page }) => {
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
  tenant = (await call('POST', '/v1/tenants', { slug: `ppa-${run}`, name: `Ppa ${run}` })).id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);

  await page.goto(`/t/${tenant}/c/${company}/integrations/channels`);
  await page.getByRole('link', { name: /Other channel providers/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Channel providers' })).toBeVisible();
  await page.getByRole('link', { name: 'Slack', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Slack' })).toBeVisible();

  await expect(page.getByRole('heading', { name: /Pairing requests/ })).toBeVisible();
  await expect(page.getByText('No pairing request for this Slack account.')).toBeVisible();
  await expect(
    page.getByText('Pairing opens once an owner or admin has verified this account.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create a pairing code' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /Connected conversations/ })).toBeVisible();
  await expect(page.getByText('No conversation is connected to this account.')).toBeVisible();
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
});
