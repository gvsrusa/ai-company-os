import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { apiOrigin as API, atApp } from './origins.js';
import { OIDC } from '../support/env.js';

/**
 * Cowork 21 — an owner opens the channel providers, sees all six with "not yet qualified" (WeChat
 * blocked), opens Slack and sees an empty account form and one qualification record per
 * operation, none passed; personal WeChat offers no setup. Real stack: Keycloak sign-in through
 * the UI and BFF, the API. No provider is contacted (no adapter is qualified in e2e).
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

test('an owner reviews provider qualification per operation', async ({ page }) => {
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
  tenant = (await call('POST', '/v1/tenants', { slug: `cha-${run}`, name: `Cha ${run}` })).id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);

  const providers = `/t/${tenant}/c/${company}/integrations/channels/adapters`;
  await page.goto(providers);
  await expect(page.getByRole('heading', { level: 1, name: 'Channel providers' })).toBeVisible();
  for (const name of ['Slack', 'Discord', 'WeCom', 'Lark / Feishu', 'DingTalk'])
    await expect(page.getByRole('link', { name, exact: true })).toBeVisible();
  await expect(page.getByText('Not set up · not yet qualified')).toHaveCount(5);
  await expect(page.getByText('Blocked', { exact: true })).toBeVisible();
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  await page.getByRole('link', { name: 'Slack', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Slack' })).toBeVisible();
  await expect(page.getByText('Acme has no Slack account yet.')).toBeVisible();
  await expect(page.getByLabel('Bot token')).toBeVisible();
  await expect(page.getByLabel('Signing secret')).toBeVisible();
  const rows = page.getByRole('table', { name: 'Qualification records' }).getByRole('row');
  await expect(rows).toHaveCount(7);
  await expect(page.getByText('Not run')).toHaveCount(4);
  await expect(page.getByText('Not supported')).toHaveCount(2);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  await page.setViewportSize({ width: 375, height: 812 });
  const records = page.getByRole('region', { name: 'Qualification records' });
  await records.focus();
  await expect(records).toBeFocused();
  expect(await records.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  const initialScrollLeft = await records.evaluate((el) => el.scrollLeft);
  await page.keyboard.press('ArrowRight');
  await expect
    .poll(() => records.evaluate((el) => el.scrollLeft))
    .toBeGreaterThan(initialScrollLeft);
  expect(
    (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze()).violations,
  ).toEqual([]);
  await page.setViewportSize({ width: 1280, height: 720 });

  await page.goto(`${providers}/wechat`);
  await expect(page.getByText(/Personal WeChat has no permitted integration/)).toBeVisible();
  await expect(page.getByRole('button', { name: /Create account|Save references/ })).toHaveCount(0);

  const missing = await page.goto(`${providers}/teams`);
  expect(missing?.status()).toBe(404);
});
