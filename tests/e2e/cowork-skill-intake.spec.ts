import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { tokenFor } from '../support/api.js';
import { OIDC } from '../support/env.js';
import { EXEC, FILE, skillMd, zip } from '../support/skill-intake.js';
import { apiOrigin, atApp } from './origins.js';

/**
 * Cowork 06b browser journey (ADR-0223 addendum): the founder uploads a ZIP holding two
 * packages, sees one accepted with its digest and one rejected for an executable file, browses
 * the accepted package's files inertly, installs only the selected one, sees who uses it, opens
 * one exact file, reviews the impact of revoking it and confirms; the pages pass axe at
 * 375/768/1440.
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

async function axe(page: Page) {
  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const scan = await new AxeBuilder({ page }).analyze();
    expect(scan.violations, `axe at ${width}px`).toEqual([]);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

test('Cowork skill intake: upload, inspect, install selected, used-by and batch revoke', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Intake ${run}`, slug: `intake-${run}` },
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
  await page.getByRole('button', { name: 'Import packages…' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('What you are uploading').selectOption('zip');
  await dialog.getByLabel('File', { exact: true }).setInputFiles({
    name: 'skills.zip',
    mimeType: 'application/zip',
    buffer: zip([
      ['release-notes/SKILL.md', FILE, skillMd('Release Notes')],
      ['release-notes/template.md', FILE, '# Template\n'],
      ['deploy/SKILL.md', FILE, skillMd('Deploy')],
      ['deploy/run.sh', EXEC, '#!/bin/sh\necho hi\n'],
    ]),
  });
  await dialog.getByRole('button', { name: 'Check packages' }).click();

  await expect(page.getByRole('heading', { name: 'Uploaded packages', level: 1 })).toBeVisible();
  await expect(page.getByText('1 of 2 accepted', { exact: false })).toBeVisible();
  // Findings name the path inside their package, listed under that package.
  await expect(
    page
      .getByRole('listitem')
      .filter({ has: page.getByRole('link', { name: 'deploy', exact: true }) })
      .getByText(/Program or executable — run\.sh:/),
  ).toBeVisible();

  await page.getByRole('link', { name: 'Release Notes' }).first().click();
  const browser = page.getByRole('region', { name: /Files of Release Notes/ });
  await browser.getByText('template.md').click();
  await expect(browser.getByText('# Template')).toBeVisible();
  await axe(page);

  await page.getByLabel(/Release Notes 1\.0\.0/).check();
  await page.getByRole('button', { name: 'Install selected' }).click();
  await expect(page.getByText('Installed Release Notes 1.0.0.')).toBeVisible();

  await page.goto(`${base}?skill=release-notes`);
  await expect(page.getByRole('heading', { name: 'Used by' })).toBeVisible();
  await expect(
    page.getByText('No employee is assigned it and no run or plan was given it.'),
  ).toBeVisible();

  const detail = await call(`/v1/companies/${acme}/skills/release-notes`, {
    h: { 'X-Tenant-Id': tenant },
  });
  await page.goto(`${base}?version=${detail.installation.versionId}&path=template.md`);
  await expect(page.getByRole('heading', { name: 'template.md', level: 1 })).toBeVisible();
  await expect(page.getByText(/^sha256:[0-9a-f]{64}$/).first()).toBeVisible();

  await page.goto(base);
  await page.getByLabel('Release Notes 1.0.0').check();
  await page.getByRole('button', { name: 'Review what this would affect' }).click();
  await expect(page.getByRole('heading', { name: 'Review the revocation' })).toBeVisible();
  await expect(page.getByText('No employee is assigned these.')).toBeVisible();
  await axe(page);
  await page.getByLabel('Reason').fill('Superseded');
  await page.getByRole('button', { name: 'Revoke 1 version' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke' }).click();
  // A recorded revocation redirects off the review; leaving earlier would race the action.
  await expect(page.getByRole('heading', { name: 'Review the revocation' })).toBeHidden();
  await page.goto(`${base}?skill=release-notes`);
  await expect(page.getByText(/Revoked · revision 2/)).toBeVisible();
});
