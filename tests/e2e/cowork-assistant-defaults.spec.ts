import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { tokenFor } from '../support/api.js';
import { OIDC } from '../support/env.js';
import { apiOrigin, atApp } from './origins.js';

/**
 * Cowork 05b browser journey (ADR-0222): manage installed assistants. Two employees are created
 * through the real API; in the browser the founder reorders them with the keyboard, gives one an
 * emoji and a suggestion, hides it from pickers and shows it again, duplicates it (the copy starts
 * hidden with no tools and shows its lineage), saves a remembered default for a project and sees
 * it resolved, and the page passes an axe scan at 375/768/1440.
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

test('Cowork assistants: order, identity, pickers, duplicate and remembered defaults', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Assistants ${run}`, slug: `assistants-${run}` },
    })
  ).id as string;
  const h = { 'X-Tenant-Id': tenant };
  const acme = (
    await call(`/v1/tenants/${tenant}/companies`, {
      method: 'POST',
      body: { slug: 'acme', name: 'Acme' },
    })
  ).id as string;
  await call(`/v1/companies/${acme}/projects`, {
    method: 'POST',
    body: { slug: 'commerce', name: 'Commerce' },
    h,
  });
  for (const name of ['Ada', 'Rex'])
    await call(`/v1/companies/${acme}/agents`, {
      method: 'POST',
      body: {
        slug: name.toLowerCase(),
        name,
        roleTitle: 'Analyst',
        instructions: `You are ${name}. Read the task first.`,
        allowedTools: ['task_details'],
        modelRoute: 'ollama:qwen3:4b',
      },
      h,
    });

  await signIn(page);
  const base = `/t/${tenant}/c/${acme}/agents/installed`;
  await page.goto(base);
  await expect(page.getByRole('heading', { name: 'Manage assistants' })).toBeVisible();
  const order = page.getByRole('list', { name: 'Installed assistants, in picker order' });
  await expect(order.getByRole('listitem')).toHaveCount(2);

  // Keyboard reorder: move Rex up, save, reload: the order survives.
  await page.getByRole('button', { name: 'Move Rex up' }).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Save order' }).click();
  await expect(page.getByText(/Saved the picker order/)).toBeVisible();
  await page.reload();
  await expect(order.getByRole('listitem').first()).toContainText('Rex');

  // Identity, suggestion and hiding from pickers.
  await order.getByRole('link', { name: 'Ada' }).click();
  await expect(page.getByRole('region', { name: 'Ada, installed assistant' })).toBeVisible();
  await page.getByLabel('Emoji instead (optional)').fill('🦊');
  await page.getByLabel('New suggestion').fill('Summarize this week’s orders');
  await page.getByLabel('Show Ada in pickers').uncheck();
  await page.getByRole('button', { name: 'Save Ada’s settings' }).click();
  await expect(page.getByText('Hidden from pickers').first()).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('Suggestion 1')).toHaveValue('Summarize this week’s orders');
  await page.getByLabel('Show Ada in pickers').check();
  await page.getByRole('button', { name: 'Save Ada’s settings' }).click();
  await expect(page.getByText('Shown in pickers').first()).toBeVisible();

  // Duplicate: the copy is a separate, hidden employee with lineage.
  await page.getByRole('button', { name: 'Duplicate…' }).click();
  await page.getByLabel('Name').fill('Ada two');
  await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
  await expect(page.getByText('Duplicated: Ada two is a new employee.')).toBeVisible();
  await expect(page.getByText('Duplicated from')).toBeVisible();
  await expect(page.getByText('Hidden from pickers').first()).toBeVisible();

  // Remembered defaults for a project, resolved against current facts.
  await page.goto(base);
  await order.getByRole('link', { name: 'Ada', exact: true }).click();
  await page.getByLabel('Applies to').selectOption({ label: 'Commerce' });
  await page.getByRole('button', { name: 'Show defaults' }).click();
  await page.getByLabel('Model', { exact: true }).selectOption({ label: 'Always ollama:qwen3:4b' });
  await page.getByRole('button', { name: 'Save my defaults' }).click();
  await expect(page.getByText(/from your fixed choice/)).toBeVisible();
  await expect(page.getByText(/declares no permission control yet/)).toBeVisible();

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    // Let the save toast finish its fade/reflow: mid-transition its text reads as half-opaque.
    await page.evaluate(() =>
      Promise.all(
        document
          .getAnimations()
          .filter((a) => a.effect?.getComputedTiming().endTime !== Infinity)
          .map((a) => a.finished.catch(() => null)),
      ),
    );
    const scan = await new AxeBuilder({ page }).analyze();
    expect(scan.violations, `axe at ${width}px`).toEqual([]);
  }
});
