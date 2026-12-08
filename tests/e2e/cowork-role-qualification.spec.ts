import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { tokenFor } from '../support/api.js';
import { OIDC } from '../support/env.js';
import { apiOrigin, atApp } from './origins.js';

/**
 * Cowork 23f browser journey: the role gallery publishes the canonical-role count from the
 * qualification projection. With the shipped catalog nothing is qualified, so the gallery says
 * "0 of 21 available", lists every canonical role as not qualified with its precise blocker, and a
 * role's record shows its workload, its open operations and that no revision is pinned. Records
 * are created through the real API with a real Keycloak token.
 */
const run = Date.now().toString(36);

async function signIn(page: Page, user = 'alice@alpha.test') {
  await page.goto('/');
  await page.fill('#username', user);
  await page.fill('#password', OIDC.password);
  await page.click('#kc-login');
  await expect(page).toHaveURL(atApp);
}

async function call(path: string, init: { method?: string; body?: unknown; h?: object } = {}) {
  const res = await fetch(`${apiOrigin}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${await tokenFor('alice@alpha.test')}`,
      'Content-Type': 'application/json',
      ...init.h,
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const json = res.status === 204 ? null : await res.json();
  if (!res.ok)
    throw new Error(`${init.method ?? 'GET'} ${path}: ${res.status} ${JSON.stringify(json)}`);
  return json;
}

test('Cowork role gallery: honest canonical-role count and blocked reasons', async ({ page }) => {
  test.setTimeout(120_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Qualified roles ${run}`, slug: `qroles-${run}` },
    })
  ).id as string;
  const acme = (
    await call(`/v1/tenants/${tenant}/companies`, {
      method: 'POST',
      body: { slug: 'acme', name: 'Acme' },
    })
  ).id as string;

  await signIn(page);
  await page.goto(`/t/${tenant}/c/${acme}/agents/gallery`);
  await expect(page.getByRole('heading', { level: 1, name: 'Role gallery' })).toBeVisible();
  const catalog = page.getByRole('region', { name: /Canonical roles/ });
  await expect(catalog.getByText('0 of 21 available in Acme.')).toBeVisible();
  await expect(
    catalog.getByText(/None of the 21 canonical roles has passed its workload/),
  ).toBeVisible();
  // Every canonical role is listed, none is offered as ready.
  await expect(catalog.getByRole('link', { name: 'Excel Creator' })).toBeVisible();
  await expect(catalog.getByRole('link', { name: 'AionUi Butler' })).toBeVisible();
  await expect(catalog.getByText('Not qualified', { exact: true })).toHaveCount(21);
  await expect(catalog.getByText(/Available here/)).toHaveCount(0);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  // Search narrows the catalog; a miss says so without a second clear-search link.
  await page.getByLabel('Search roles').fill('mermaid');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(catalog.getByRole('link', { name: 'Beautiful Mermaid' })).toBeVisible();
  await expect(catalog.getByRole('link', { name: 'Excel Creator' })).toHaveCount(0);

  // A role's record: workload, open operations, no pinned revision, no hire action.
  await page.goto(`/t/${tenant}/c/${acme}/agents/gallery`);
  await catalog.getByRole('link', { name: '3D Morph PPT' }).click();
  await expect(page.getByRole('heading', { level: 1, name: '3D Morph PPT' })).toBeVisible();
  await expect(page.locator('#catalog-role')).toBeFocused();
  await expect(page.getByText('Not qualified: it is not offered as ready anywhere.')).toBeVisible();
  await expect(page.getByText('None pinned').first()).toBeVisible();
  await expect(page.getByText(/reports embedded 3D as unsupported/).first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Workload' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Preview and hire…' })).toHaveCount(0);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByRole('heading', { level: 1, name: '3D Morph PPT' })).toBeVisible();
    await page.screenshot({
      path: `test-results/cowork-role-qualification-${width}.png`,
      fullPage: true,
    });
  }
});
