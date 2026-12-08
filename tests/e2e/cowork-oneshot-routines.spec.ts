import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { tokenFor } from '../support/api.js';
import { OIDC } from '../support/env.js';
import { apiOrigin, atApp } from './origins.js';

/**
 * Cowork 19a browser journey (BATCH4 §19a, ADR-0231): open Routines under More sections, preview
 * one occurrence (local time and UTC, maximum spend), approve it with **Approve one-shot**, read
 * the record with its authority apart from its disposition, then cancel it. Records are created
 * through the real API with a real Keycloak token.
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

test('Routines: preview, approve one-shot, read its disposition and cancel', async ({ page }) => {
  test.setTimeout(180_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Routines ${run}`, slug: `routines-${run}` },
    })
  ).id as string;
  const h = { 'X-Tenant-Id': tenant };
  const company = (
    await call(`/v1/tenants/${tenant}/companies`, {
      method: 'POST',
      body: { slug: 'acme', name: 'Acme' },
    })
  ).id as string;
  await call(`/v1/companies/${company}/projects`, {
    method: 'POST',
    body: { slug: 'commerce', name: 'Commerce' },
    h,
  });
  await call(`/v1/companies/${company}/execution-policy`, {
    method: 'PUT',
    body: {
      allowedTools: ['task_details'],
      allowedModelRoutes: ['ollama:qwen3:4b'],
      maxSteps: 3,
      maxToolCalls: 2,
      maxTotalTokens: 50_000,
      maxDurationSeconds: 120,
      maxCostMicros: 0,
    },
    h: { ...h, 'If-Match': '"0"' },
  });
  await call(`/v1/companies/${company}/agents`, {
    method: 'POST',
    body: {
      slug: 'digest',
      name: 'Digest writer',
      roleTitle: 'Analyst',
      instructions: 'Write the digest.',
      allowedTools: ['task_details'],
      modelRoute: 'ollama:qwen3:4b',
    },
    h,
  });

  await signIn(page);
  await page.goto(`/t/${tenant}/c/${company}/routines`);
  await expect(page.getByRole('heading', { name: 'Routines', level: 1 })).toBeVisible();
  await expect(page.getByText('No routine yet.')).toBeVisible();

  // Two hours from now in UTC, as a wall clock.
  const due = new Date(Date.now() + 2 * 3_600_000).toISOString().slice(0, 16);
  await page.getByLabel('Title').fill('Morning digest');
  await page.getByLabel('Instruction').fill('Summarize what changed since yesterday.');
  await page.getByLabel('Local date and time').fill(due);
  await page.getByLabel('Time zone').fill('UTC');
  await page.getByRole('button', { name: 'Preview' }).click();

  const preview = page.getByRole('region', { name: 'Preview' });
  await expect(preview.getByText(`${due.replace('T', ' ')} UTC`).first()).toBeVisible();
  await expect(preview.getByText('$0 (unpaid)')).toBeVisible();
  await preview.getByRole('button', { name: 'Approve one-shot' }).click();

  await expect(page.getByRole('heading', { name: 'Morning digest', level: 1 })).toBeVisible();
  await expect(page.getByText('Enabled', { exact: true })).toBeVisible();
  await expect(page.getByText('Scheduled', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'History' })).toBeVisible();

  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(axe.violations).toEqual([]);

  await page.getByRole('button', { name: 'Cancel routine' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel routine' }).click();
  await expect(page.getByText('Cancelled', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cancel routine' })).toHaveCount(0);
});
