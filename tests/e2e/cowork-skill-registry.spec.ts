import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { tokenFor } from '../support/api.js';
import { OIDC } from '../support/env.js';
import { apiOrigin, atApp } from './origins.js';

/**
 * Cowork 25 browser journey (ADR-0234): the founder searches the public skill registry from the
 * skills catalog with the keyboard. The local stack configures no qualified registry (live access
 * stays disabled until qualified, and no stand-in runs here), so the page shows the distinct
 * "registry unavailable" remedy, keeps the search terms, offers the upload path instead, and an
 * unknown package link shows the same remedy. Real stack: Keycloak sign-in through the UI and BFF,
 * the Rust API. No traffic leaves for a public registry. Axe passes at 375/768/1440.
 */
const run = Date.now().toString(36);

async function signIn(page: Page, user = 'alice@alpha.test') {
  await page.goto('/');
  await page.fill('#username', user);
  await page.fill('#password', OIDC.password);
  await page.click('#kc-login');
  await expect(page).toHaveURL(atApp);
}

async function call(path: string, init: { method?: string; body?: unknown } = {}) {
  const res = await fetch(`${apiOrigin}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${await tokenFor('alice@alpha.test')}`,
      'Content-Type': 'application/json',
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${path}: ${res.status} ${JSON.stringify(json)}`);
  return json;
}

async function axe(page: Page) {
  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const scan = await new AxeBuilder({ page }).analyze();
    expect(scan.violations, `axe at ${width}px`).toEqual([]);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

test('Cowork skill registry: keyboard search shows the unavailable-registry remedy', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Registry ${run}`, slug: `registry-${run}` },
    })
  ).id as string;
  const acme = (
    await call(`/v1/tenants/${tenant}/companies`, {
      method: 'POST',
      body: { slug: 'acme', name: 'Acme' },
    })
  ).id as string;

  await signIn(page);
  const base = `/t/${tenant}/c/${acme}/agents/skills`;
  await page.goto(base);
  const registry = page
    .getByRole('region', { name: 'Public registry' })
    .or(page.locator('#registry'));
  await expect(registry.first()).toBeVisible();
  await expect(
    page.getByText('Only the words you search for and the version you choose'),
  ).toBeVisible();

  // Keyboard only: focus the search field, type, submit with Enter.
  const field = page.getByRole('searchbox', { name: 'Search public skills' });
  await field.focus();
  await page.keyboard.type('pdf forms');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/rq=pdf\+forms/);
  const alert = page
    .getByRole('alert')
    .filter({ hasText: 'public skill registry is not available' });
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('upload the package instead');
  await expect(page.getByRole('searchbox', { name: 'Search public skills' })).toHaveValue(
    'pdf forms',
  );
  // The upload path remains available as the remedy.
  await expect(page.getByRole('button', { name: 'Import packages…' })).toBeVisible();
  await axe(page);

  // A direct package link shows the same remedy; nothing is imported.
  await page.goto(`${base}?rpkg=pdf-forms#registry`);
  await expect(
    page.getByRole('alert').filter({ hasText: 'public skill registry is not available' }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: /Review import/ })).toHaveCount(0);
  await axe(page);
});
