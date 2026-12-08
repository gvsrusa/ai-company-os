import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { tokenFor } from '../support/api.js';
import { OIDC } from '../support/env.js';
import { apiOrigin, atApp } from './origins.js';

/**
 * Cowork 19b browser journey (BATCH5 §19b, ADR-0231 addendum): from Routines open **Schedule
 * recurring work**, preview a daily interval (upcoming local and UTC times, skip missed), approve
 * it, read the schedule beside its occurrence ledger, pause it, review what resuming would do to
 * missed instants, resume, then cancel. Records are created through the real API with a real
 * Keycloak token.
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

test('Recurring routines: preview, approve, pause, review resume, resume and cancel', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Recurring ${run}`, slug: `recurring-${run}` },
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
  await expect(page.getByText('No recurring schedule yet.')).toBeVisible();
  await page.getByRole('link', { name: 'Schedule recurring work' }).click();
  await expect(
    page.getByRole('heading', { name: 'Schedule recurring work', level: 1 }),
  ).toBeVisible();

  const first = new Date(Date.now() + 2 * 3_600_000).toISOString().slice(0, 16);
  const ends = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 16);
  await page.getByLabel('Title').fill('Daily digest');
  await page.getByLabel('Instruction').fill('Summarize what changed since yesterday.');
  await page.getByLabel('Repeat').selectOption('interval');
  await page.getByLabel('Interval (minutes)').fill('1440');
  await page.getByLabel('First time (interval)').fill(first);
  await page.getByLabel('Time zone').fill('UTC');
  await page.getByLabel('Authority ends (UTC)').fill(ends);
  await page.getByRole('button', { name: 'Preview', exact: true }).click();

  const preview = page.getByRole('region', { name: 'Preview' });
  await expect(preview.getByRole('table', { name: 'Next occurrences' })).toBeVisible();
  await expect(preview.getByText(first.replace('T', ' ')).first()).toBeVisible();
  await expect(preview.getByText('Skipped; none run late.')).toBeVisible();
  await preview.getByRole('button', { name: 'Approve schedule' }).click();

  await expect(page.getByRole('heading', { name: 'Daily digest', level: 1 })).toBeVisible();
  await expect(page.getByText('Enabled', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Occurrences' })).toBeVisible();
  await expect(page.getByText('Scheduled', { exact: true }).first()).toBeVisible();

  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(axe.violations).toEqual([]);

  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(page.getByText('Paused', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Resume' })).toBeVisible();
  await expect(page.getByText('Missed while paused')).toBeVisible();
  await expect(
    page.getByText('Not approved for this schedule: missed instants never run.'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Resume', exact: true }).click();
  await expect(page.getByText('Enabled', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Cancel schedule' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel schedule' }).click();
  await expect(page.getByText('Cancelled', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cancel schedule' })).toHaveCount(0);
});
