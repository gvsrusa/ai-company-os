import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { apiOrigin as API, atApp } from './origins.js';
import { OIDC } from '../support/env.js';

/**
 * Cowork 15 (ADR-0221) — an owner authorizes unattended paid work from Operations, keyboard
 * only, sees the $0 default first and the saved limits after; a stale second save is refused
 * with the current state kept. Real stack: Keycloak sign-in through the UI and BFF, the API.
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

test('an owner authorizes unattended spend from Operations with the keyboard', async ({ page }) => {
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
  tenant = (await call('POST', '/v1/tenants', { slug: `fair-${run}`, name: `Fair ${run}` })).json
    .id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).json.id;

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/t/${tenant}/operations`);
    await expect(page.getByText(/runs nobody is watching may spend \$0/)).toBeVisible();
    await expect(page.getByText('Nothing is waiting to start.')).toBeVisible();
    await page.screenshot({
      path: `test-results/cowork-fair-admission-${width}.png`,
      fullPage: true,
    });
  }

  const axe = await new AxeBuilder({ page }).include('#admission-h').analyze();
  expect(axe.violations).toEqual([]);

  // Keyboard only: open the form, fill it, submit.
  // The company name is a visually hidden suffix; Chromium joins it with a space before the colon.
  const trigger = page.getByRole('button', { name: /^Authorize unattended spend\s?: Acme$/ });
  await trigger.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Unattended paid work for Acme' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Most one run may spend (US dollars)').fill('2');
  await dialog.getByLabel('Most the company may spend per 24 hours (US dollars)').fill('5');
  await dialog.getByRole('button', { name: 'Save limits' }).press('Enter');
  await expect(dialog.getByText(/from 0 to 1 US dollar/)).toBeVisible();
  await expect(dialog.getByLabel('Most one run may spend (US dollars)')).toBeFocused();
  await dialog.getByLabel('Most one run may spend (US dollars)').fill('0.50');
  await dialog.getByRole('button', { name: 'Save limits' }).press('Enter');
  await expect(page.getByText(/Saved the unattended spend limits of Acme/)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(
    page.getByText(/may spend up to \$0\.50 each and \$5\.00 per 24 hours/),
  ).toBeVisible();

  // Someone else changes it first: the stale form is refused and nothing is overwritten.
  await page.getByRole('button', { name: /^Change unattended spend\s?: Acme$/ }).click();
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
  const other = await call(
    'PUT',
    `/v1/companies/${company}/admission-limits`,
    { perOccurrenceMicros: 100_000, rolling24hMicros: 1_000_000, expiresAt },
    { 'If-Match': '"1"' },
  );
  expect(other.status).toBe(200);
  await page.getByRole('button', { name: 'Save limits' }).click();
  await expect(
    page.getByText(
      /changed this company’s unattended limits|changed this company's unattended limits/,
    ),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await page.reload();
  await expect(
    page.getByText(/may spend up to \$0\.10 each and \$1\.00 per 24 hours/),
  ).toBeVisible();
});
