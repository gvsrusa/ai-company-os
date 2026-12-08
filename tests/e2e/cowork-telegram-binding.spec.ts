import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { apiOrigin as API, atApp } from './origins.js';
import { OIDC } from '../support/env.js';

/**
 * Cowork 20 (ADR-0232) — an owner opens Channels, sees that Telegram is not yet qualified and that
 * the company has no bot, then continues on "another device" with a one-use sign-in code: keyboard
 * only, the link opens the Continue page, continuing returns to Channels, and the used link is
 * refused. A chat draft id that is not theirs is not found. Real stack: Keycloak sign-in through
 * the UI and BFF, the API. No traffic reaches Telegram (the adapter is not qualified here).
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

test('an owner sees the channel setup and hands off to another device', async ({ page }) => {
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
  tenant = (await call('POST', '/v1/tenants', { slug: `tg-${run}`, name: `Tg ${run}` })).id;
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
  await expect(page.getByText('not yet qualified').first()).toBeVisible();
  await expect(page.getByText('Acme has no Telegram bot yet.')).toBeVisible();
  // Without a verified bot nobody can start a connection.
  await expect(page.getByText('Connecting a chat needs a verified bot.')).toBeVisible();
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations).toEqual([]);

  // Keyboard only: show the sign-in code.
  const show = page.getByRole('button', { name: 'Show sign-in code' });
  await show.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('img', { name: /QR code of the sign-in link/ })).toBeVisible();
  const link = page.locator('a[href*="/handoff/"]');
  const url = new URL((await link.getAttribute('href'))!);
  expect(url.pathname).toMatch(new RegExp(`^/t/${tenant}/handoff/[A-Za-z0-9_-]{43}$`));
  await expect(page.getByRole('button', { name: 'Refresh code' })).toBeVisible();

  // The "other device" (same signed-in person) opens it; opening alone redeems nothing.
  await page.goto(url.pathname);
  await expect(
    page.getByRole('heading', { level: 1, name: 'Continue on this device' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`${channels}$`));

  // Used once: the same link is refused and grants nothing.
  await page.goto(url.pathname);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.locator('#main').getByRole('alert')).toContainText('already used');

  // A draft id that is not this person's is not found.
  const res = await page.goto(
    `/t/${tenant}/c/${company}/integrations/channels/drafts/00000000-0000-4000-8000-000000000000`,
  );
  expect(res?.status()).toBe(404);
});
