import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { tokenFor } from '../support/api.js';
import { OIDC } from '../support/env.js';
import { cardText, png, v2Card } from '../support/roleplay-cards.js';
import { apiOrigin, atApp } from './origins.js';

/**
 * Cowork 05c browser journey (ADR-0240): the founder proposes a change from an assistant's
 * settings, reviews the diff, applies it (focus returns to the originating field), then imports a
 * PNG character card after reading what was extracted. Axe at 375/768/1440.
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

test('Cowork proposals: propose, review, apply and import a character card', async ({
  page,
}, info) => {
  test.setTimeout(180_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Proposals ${run}`, slug: `proposals-${run}` },
    })
  ).id as string;
  const h = { 'X-Tenant-Id': tenant };
  const acme = (
    await call(`/v1/tenants/${tenant}/companies`, {
      method: 'POST',
      body: { slug: 'acme', name: 'Acme' },
    })
  ).id as string;
  const ada = (
    await call(`/v1/companies/${acme}/agents`, {
      method: 'POST',
      body: {
        slug: 'ada',
        name: 'Ada',
        roleTitle: 'Analyst',
        instructions: 'Read the task first.',
        modelRoute: 'ollama:qwen3:4b',
      },
      h,
    })
  ).id as string;

  await signIn(page);
  const installed = `/t/${tenant}/c/${acme}/agents/installed?agent=${ada}`;
  await page.goto(installed);
  await page.getByRole('button', { name: 'Propose a change…' }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Avatar').selectOption('spark');
  await sheet.getByRole('button', { name: 'Create proposal' }).click();

  const review = page.getByRole('region', { name: 'Proposal under review' });
  await expect(review).toBeVisible();
  await expect(review.getByRole('table')).toContainText('Spark');
  await expect(review).toContainText('An owner or admin applies this');
  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations, `axe at ${width}`).toEqual([]);
    await page.screenshot({ path: info.outputPath(`proposal-${width}.png`), fullPage: true });
  }
  await review.getByRole('button', { name: 'Apply this change' }).click();
  await expect(page).toHaveURL(/#settings-avatar$/);
  await expect(page.locator('#settings-avatar')).toBeFocused();
  await expect(page.locator('#settings-avatar')).toHaveValue('spark');

  // Roleplay card: preview first, nothing is created until the import.
  await page.goto(`/t/${tenant}/c/${acme}/agents/roleplay-import`);
  await page.getByLabel(/Character card/).setInputFiles({
    name: 'mira.png',
    mimeType: 'image/png',
    buffer: png(cardText('chara', v2Card('Captain Mira'))),
  });
  await page.getByRole('button', { name: 'Preview card' }).click();
  await expect(page.getByRole('heading', { name: 'Captain Mira' })).toBeVisible();
  await expect(page.getByText('Extension: never run')).toBeVisible();
  await expect(page.getByText('sk-test-never-echoed')).toHaveCount(0);
  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const axe = await new AxeBuilder({ page }).analyze();
    expect(axe.violations, `axe at ${width}`).toEqual([]);
    await page.screenshot({ path: info.outputPath(`card-${width}.png`), fullPage: true });
  }
  await page.getByRole('button', { name: 'Create Captain Mira' }).click();
  await expect(page).toHaveURL(/agents\/installed\?agent=/);
  await expect(page.getByRole('heading', { name: 'Captain Mira', level: 1 })).toBeVisible();
});
