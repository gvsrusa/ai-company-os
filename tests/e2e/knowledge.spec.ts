import { atApp } from './origins.js';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const run = Date.now().toString(36);

async function a11y(page: Page, where: string) {
  const r = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(
    r.violations
      .filter((v) => v.impact === 'critical' || v.impact === 'serious')
      .map((v) => `${where}: ${v.id} ${v.help}`),
  ).toEqual([]);
}

test('Knowledge: record kinds with provenance, see authority errors, search', async ({ page }) => {
  await page.goto('/');
  await page.fill('#username', 'alice@alpha.test');
  await page.fill('#password', 'dev-only-Password1!');
  await page.click('#kc-login');
  await expect(page).toHaveURL(atApp);
  const more = page.getByText('Create another organization');
  if (await more.isVisible()) await more.click();
  await page.getByLabel('Organization name').fill(`Knowledge ${run}`);
  await page.getByLabel('URL name').fill(`knowledge-${run}`);
  await page.getByRole('button', { name: 'Create organization' }).click();
  // The company form opens in a dialog (docs/design/enterprise-ui.md).
  await page.getByRole('button', { name: /^(Create the first company|New company)$/ }).click();
  await page.getByLabel('Company name').fill('Acme');
  await page.getByLabel('URL name').fill('acme');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect(page).toHaveURL(/\/c\/[0-9a-f-]{36}$/);

  await page
    .getByRole('navigation', { name: 'Company sections' })
    .getByRole('link', { name: 'Knowledge' })
    .click();
  await expect(page.getByText('Nothing has been recorded yet.')).toBeVisible();
  await a11y(page, 'knowledge (empty)');

  // The form is a drawer behind the header button; it closes on success (message as a toast).
  const open = page.getByRole('button', { name: 'Record knowledge' });
  const form = page.getByRole('dialog', { name: 'Record knowledge' });
  await open.click();
  // A fact without a source is refused with a field error (KNW-008).
  await form.getByLabel('Kind').selectOption('fact');
  await form.getByLabel('Title', { exact: true }).fill('Orders API base path');
  await form.getByLabel('Content').fill('The orders API is served under /orders.');
  await form.getByRole('button', { name: 'Record' }).click();
  await expect(form.getByText('A fact needs a source URI')).toBeVisible();
  await form.getByLabel('Source', { exact: true }).selectOption('api_spec');
  await form.getByLabel('Source link').fill('https://git.example.test/acme/orders/openapi.json');
  await form.getByLabel('Source revision').fill('a1b2c3d');
  await form.getByRole('button', { name: 'Record' }).click();
  await expect(page.getByText('Recorded “Orders API base path” as a fact.')).toBeVisible();
  await expect(form).toHaveCount(0);

  await open.click();
  await form.getByLabel('Kind').selectOption('inference');
  await form.getByLabel('Title', { exact: true }).fill('Orders likely paged by cursor');
  await form.getByLabel('Content').fill('Other list endpoints use cursors.');
  await form.getByLabel('Valid until').fill('2026-01-01');
  await form.getByRole('button', { name: 'Record' }).click();
  await expect(form.getByText('validUntil must be after capturedAt')).toBeVisible();
  await form.getByLabel('Valid until').fill('2099-01-01');
  await form.getByRole('button', { name: 'Record' }).click();
  await expect(
    page.getByText('Recorded “Orders likely paged by cursor” as an inference.'),
  ).toBeVisible();
  await expect(form).toHaveCount(0);

  await page.getByLabel('Search company knowledge').fill('orders');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  const results = page.getByRole('region', { name: /results? for “orders”/ });
  await expect(results.locator('[data-kind="fact"]')).toHaveText('Fact');
  await expect(results.locator('[data-kind="inference"]')).toHaveText('Inference');
  await expect(results).toContainText('API specification');
  await expect(results).toContainText('a1b2c3d');
  await expect(results).toContainText('Valid until');
  await a11y(page, 'knowledge (results)');
});
