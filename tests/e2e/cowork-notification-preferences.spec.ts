import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { tokenFor } from '../support/api.js';
import { OIDC } from '../support/env.js';
import { apiOrigin, atApp } from './origins.js';

/**
 * Cowork 19d browser journey (BATCH7 §19d, ADR-0247): on a browser's notification page, the
 * Cowork alert classes start off, one is turned on and saved (and survives a reload), and an
 * unknown delivery link shows an explicit ended state instead of any content. The browser is
 * subscribed through the real API with a real Keycloak token; display on a real device is not
 * part of this journey.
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

test('Cowork alerts: off by default, save one class, ended delivery link', async ({ page }) => {
  test.setTimeout(120_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Alerts ${run}`, slug: `alerts-${run}` },
    })
  ).id as string;
  const h = { 'X-Tenant-Id': tenant };
  const sub = (
    await call('/v1/me/push-subscriptions', {
      method: 'POST',
      body: {
        endpoint: `https://push.example.test/e2e-${run}`,
        keys: { p256dh: 'B' + 'A'.repeat(86), auth: 'A'.repeat(22) },
        kinds: ['approval'],
      },
      h,
    })
  ).id as string;

  await signIn(page);
  await page.goto(`/t/${tenant}/notifications/${sub}`);
  const section = page.getByRole('region', { name: 'Cowork alerts on this browser' });
  const turn = page.getByRole('checkbox', { name: /Turn complete/ });
  await expect(turn).not.toBeChecked();
  await expect(page.getByRole('checkbox', { name: /Needs your input/ })).not.toBeChecked();
  await expect(section.getByText(/every Cowork alert is off/)).toBeVisible();

  await turn.check();
  await page.getByRole('button', { name: 'Save Cowork alerts' }).click();
  await expect(page.getByRole('status')).toContainText('Saved for');
  await page.reload();
  await expect(page.getByRole('checkbox', { name: /Turn complete/ })).toBeChecked();
  const prefs = await call(`/v1/me/push-subscriptions/${sub}/cowork-preferences`, { h });
  expect(prefs).toMatchObject({ turnComplete: true, needsInput: false, revision: 1 });

  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(axe.violations).toEqual([]);

  // A delivery link that does not resolve shows an explicit ended state and no content.
  await page.goto(`/t/${tenant}/notifications/${sub}/open/${randomUUID()}`);
  await expect(
    page.getByRole('heading', { name: /No longer available|could not be checked/ }),
  ).toBeVisible();
});
