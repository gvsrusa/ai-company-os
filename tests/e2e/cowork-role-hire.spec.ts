import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { tokenFor } from '../support/api.js';
import { OIDC } from '../support/env.js';
import { apiOrigin, atApp } from './origins.js';

/**
 * Cowork 05 browser journey (ADR-0218): a real blueprint is captured from a source company with
 * two roles, then one role is previewed in the role gallery, the preview goes stale when the
 * destination's execution policy changes and is reviewed again, the role is hired, appears on the
 * Team roster (02) and is offered as the planner in the Cowork composer (04). Records are created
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

test('Cowork role gallery: preview, stale re-review, hire, roster and composer', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Roles ${run}`, slug: `roles-${run}` },
    })
  ).id as string;
  const h = { 'X-Tenant-Id': tenant };
  const company = async (slug: string, name: string) =>
    (await call(`/v1/tenants/${tenant}/companies`, { method: 'POST', body: { slug, name } }))
      .id as string;
  const source = await company('studio', 'Studio');
  const acme = await company('acme', 'Acme');
  await call(`/v1/companies/${acme}/projects`, {
    method: 'POST',
    body: { slug: 'commerce', name: 'Commerce' },
    h,
  });
  for (const [slug, name, title] of [
    ['planner', 'Planner', 'Planner'],
    ['reviewer', 'Independent reviewer', 'Reviewer'],
  ] as const)
    await call(`/v1/companies/${source}/agents`, {
      method: 'POST',
      body: {
        slug,
        name,
        roleTitle: title,
        instructions: `Read the task, its criteria and its evidence before writing anything. You are the ${title}.`,
        allowedTools: ['task_details'],
        modelRoute: 'ollama:qwen3:4b',
      },
      h,
    });
  const blueprint = (
    await call(`/v1/companies/${source}/blueprints`, {
      method: 'POST',
      body: { name: 'Review team' },
      h,
    })
  ).id as string;
  await call(`/v1/companies/${source}/blueprints/${blueprint}/versions`, {
    method: 'POST',
    body: {},
    h,
  });

  await signIn(page);
  // Entry point: AI employees links to the gallery.
  await page.goto(`/t/${tenant}/c/${acme}/agents`);
  await page.getByRole('link', { name: 'Hire a role from a template' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Role gallery' })).toBeVisible();
  await expect(page.getByText('Planner', { exact: true })).toBeVisible();

  // Search with no match, then clear.
  await page.getByLabel('Search roles').fill('invoice');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByText('No role matches “invoice”.')).toBeVisible();
  await page.getByRole('link', { name: 'Clear search' }).click();

  // Preview one role against Acme.
  await page.getByRole('link', { name: 'Independent reviewer' }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Independent reviewer' })).toBeVisible();
  await expect(page.getByText('Can be hired')).toBeVisible();
  await expect(page.getByText('Adds 1 from revision 1').first()).toBeVisible();
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  // The destination policy changes while the sheet is open: the hire is refused as stale.
  await page.getByRole('button', { name: 'Hire role…' }).click();
  await call(`/v1/companies/${acme}/execution-policy`, {
    method: 'PUT',
    body: {
      allowedTools: ['task_details'],
      allowedModelRoutes: ['ollama:qwen3:4b'],
      maxSteps: 3,
      maxToolCalls: 2,
      maxTotalTokens: 50_000,
      maxDurationSeconds: 120,
    },
    h: { ...h, 'If-Match': '"0"' },
  });
  await page.getByRole('button', { name: 'Hire employee' }).click();
  await expect(page.getByText(/execution policy changed \(version 0 is now 1\)/)).toBeVisible();

  // Review the refreshed preview and hire.
  await page.getByRole('button', { name: 'Hire employee' }).click();
  await expect(page).toHaveURL(/hired=/);
  await expect(
    page.getByText('Hired: Independent reviewer is now an employee of Acme.'),
  ).toBeVisible();
  await expect(page.getByText('Already hired here')).toBeVisible();

  // The employee is on the Team roster (02) …
  await page.getByRole('link', { name: 'See it on the team' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Independent reviewer' })).toBeVisible();
  // … and the composer (04) offers it as the planner.
  await page.getByRole('link', { name: 'Plan with Independent reviewer' }).click();
  await expect(page.getByLabel('AI employee who plans')).toHaveValue(/.+/);
  await expect(page.getByLabel('AI employee who plans')).toContainText('Independent reviewer');

  // Exactly one employee was hired: no sibling (the Planner) came with it.
  const agents = (await call(`/v1/companies/${acme}/agents`, { h })) as { items: unknown[] };
  expect(agents.items).toHaveLength(1);
});
