import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { tokenFor } from '../support/api.js';
import { OIDC } from '../support/env.js';
import { apiOrigin, atApp } from './origins.js';

/**
 * Cowork 06 browser journey (ADR-0223): the founder opens Skills, reviews a built-in's digest, the
 * tools it needs and who could use it, installs it, assigns it to an employee, sees a pasted
 * package with altered bytes fail verification, revokes the installed version, and the page
 * passes an axe scan at 375/768/1440.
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

test('Cowork skills: review, install, assign, failed verification and revoke', async ({ page }) => {
  test.setTimeout(180_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Skills ${run}`, slug: `skills-${run}` },
    })
  ).id as string;
  const h = { 'X-Tenant-Id': tenant };
  const acme = (
    await call(`/v1/tenants/${tenant}/companies`, {
      method: 'POST',
      body: { slug: 'acme', name: 'Acme' },
    })
  ).id as string;
  await call(`/v1/companies/${acme}/agents`, {
    method: 'POST',
    body: {
      slug: 'ada',
      name: 'Ada',
      roleTitle: 'Analyst',
      instructions: 'Read the task first.',
      allowedTools: ['task_details'],
      modelRoute: 'ollama:qwen3:4b',
    },
    h,
  });

  await signIn(page);
  const base = `/t/${tenant}/c/${acme}/agents/skills`;
  await page.goto(base);
  await expect(page.getByRole('heading', { name: 'Skills', level: 1 })).toBeVisible();
  await expect(page.getByText('No skill is installed in Acme.')).toBeVisible();

  await page.getByRole('link', { name: 'Criteria check' }).first().click();
  await page.getByRole('button', { name: 'Review installation…' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/^sha256:[0-9a-f]{64}$/)).toBeVisible();
  await expect(dialog.getByText('Installing grants no tools', { exact: false })).toBeVisible();
  await dialog.getByRole('button', { name: 'Install 1.0.0' }).click();
  await expect(page.getByText(/Installed 1\.0\.0 · revision 1/)).toBeVisible();

  await page.getByRole('button', { name: 'Assign' }).first().click();
  await expect(page.getByText('Assigned · can use it')).toBeVisible();

  // A package whose bytes differ from its manifest is refused before review.
  await page.goto(base);
  await page.getByRole('button', { name: 'Import a skill…' }).click();
  const bad = {
    manifest: {
      schema: 'aicos.skill/v1',
      key: 'tampered',
      name: 'Tampered',
      version: '1.0.0',
      description: 'x',
      publisher: { kind: 'company', name: 'Acme' },
      source: { kind: 'company', ref: null },
      requiredTools: [],
      inputs: [],
      outputs: [],
      compatibility: { runtime: 'aicos-agent-runtime/1' },
      files: [
        { path: 'SKILL.md', kind: 'instructions', digest: `sha256:${'0'.repeat(64)}`, bytes: 2 },
      ],
    },
    files: [{ path: 'SKILL.md', content: 'hi' }],
  };
  await page.getByLabel('Package JSON').fill(JSON.stringify(bad));
  await page.getByRole('button', { name: 'Verify package' }).click();
  await expect(page.getByText(/Verification failed/)).toBeVisible();
  await page.keyboard.press('Escape');

  await page.goto(`${base}?skill=criteria-check`);
  await page.getByRole('button', { name: 'Revoke…' }).click();
  await page.getByLabel('Reason').fill('Wrong format');
  await page.getByRole('dialog').getByRole('button', { name: 'Revoke' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke' }).click();
  await expect(page.getByText(/Revoked · revision 2/)).toBeVisible();

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const scan = await new AxeBuilder({ page }).analyze();
    expect(scan.violations, `axe at ${width}px`).toEqual([]);
  }
});
