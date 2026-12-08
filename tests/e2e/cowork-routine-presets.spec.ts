import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { tokenFor } from '../support/api.js';
import { OIDC } from '../support/env.js';
import { apiOrigin, atApp } from './origins.js';

/**
 * Cowork 19c browser journey (BATCH6 §19c, ADR-0231 addendum 2): on a conversation's Routines
 * page, create a weekday routine from a preset with a selected message as its instruction,
 * approve exactly the preview, then Run now after a confirmation naming the routine, its bound
 * and the unmoved next trigger, and read the manual occurrence in the ledger. Records are created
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

test('Conversation routines: preset + history draft, approve, Run now and the ledger', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Presets ${run}`, slug: `presets-${run}` },
    })
  ).id as string;
  const h = { 'X-Tenant-Id': tenant };
  const company = (
    await call(`/v1/tenants/${tenant}/companies`, {
      method: 'POST',
      body: { slug: 'acme', name: 'Acme' },
    })
  ).id as string;
  const project = (
    await call(`/v1/companies/${company}/projects`, {
      method: 'POST',
      body: { slug: 'commerce', name: 'Commerce' },
      h,
    })
  ).id as string;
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
  const session = (
    await call(`/v1/projects/${project}/cowork-sessions`, {
      method: 'POST',
      body: { title: 'Checkout review', clientSessionId: randomUUID() },
      h,
    })
  ).session.id as string;
  await call(`/v1/cowork-sessions/${session}/messages`, {
    method: 'POST',
    body: {
      clientMessageId: randomUUID(),
      expectedRevision: 0,
      body: 'Every weekday morning list the failed checkouts.',
    },
    h,
  });

  await signIn(page);
  await page.goto(`/t/${tenant}/c/${company}/cowork/sessions/routines?session=${session}`);
  await expect(
    page.getByRole('heading', { level: 1, name: 'Routines of this conversation' }),
  ).toBeVisible();
  await expect(page.getByText('This conversation has no routines yet.')).toBeVisible();

  const ends = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 16);
  await page.getByLabel('Title').fill('Checkout digest');
  await page.getByLabel('Repeat').selectOption('weekdays');
  await page.getByLabel('Time of day').fill('07:30');
  await page.getByLabel('Time zone').fill('UTC');
  await page.getByRole('checkbox', { name: /Message #1/ }).check();
  await page.getByLabel('Authority ends (UTC)').fill(ends);
  await page.getByRole('button', { name: 'Preview', exact: true }).click();

  const preview = page.getByRole('region', { name: /Preview/ });
  await expect(preview.getByRole('table', { name: 'Next occurrences' })).toBeVisible();
  await expect(preview.getByText('30 7 * * 1-5')).toBeVisible();
  await expect(preview.getByText(/from the selected passages/)).toBeVisible();
  await preview.getByRole('button', { name: 'Approve routine' }).click();

  const item = page.getByRole('listitem').filter({ hasText: 'Checkout digest' });
  await expect(item.getByText('Enabled', { exact: true })).toBeVisible();
  await expect(item.getByText(/Scheduled/).first()).toBeVisible();

  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(axe.violations).toEqual([]);

  await item.getByRole('button', { name: 'Run now' }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog.getByText(/does not move/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Run now' }).click();
  await expect(page.getByText(/next scheduled trigger did not move/)).toBeVisible();
  await expect(item.getByRole('cell', { name: 'Run now' })).toBeVisible();
});
