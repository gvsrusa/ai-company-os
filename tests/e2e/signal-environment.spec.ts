import { atApp } from './origins.js';
import { expect, test } from '@playwright/test';

const run = Date.now().toString(36);

/**
 * ADR-0068 §1: the web signal form records the environment a signal was observed in, and
 * "Not reported" sends none (NULL, not "any"). Each signal page shows what was recorded.
 */
test('OPS-004: report staging, production and unreported signals through the form', async ({
  page,
}) => {
  await page.goto('/');
  await page.fill('#username', 'alice@alpha.test');
  await page.fill('#password', 'dev-only-Password1!');
  await page.click('#kc-login');
  await expect(page).toHaveURL(atApp);
  const more = page.getByText('Create another organization');
  if (await more.isVisible()) await more.click();
  await page.getByLabel('Organization name').fill(`Env ${run}`);
  await page.getByLabel('URL name').fill(`env-${run}`);
  await page.getByRole('button', { name: 'Create organization' }).click();
  await page.getByRole('button', { name: /^(Create the first company|New company)$/ }).click();
  await page.getByLabel('Company name').fill('Acme');
  await page.getByLabel('URL name').fill('acme');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect(page).toHaveURL(/\/c\/[0-9a-f-]{36}$/);
  await page
    .getByRole('navigation', { name: 'Company sections' })
    .getByRole('link', { name: 'Incidents' })
    .click();
  await expect(page).toHaveURL(/\/incidents$/);
  const incidents = page.url();

  for (const [choice, shown] of [
    ['staging', 'Staging'],
    ['production', 'Production'],
    ['', 'Not reported'],
  ] as const) {
    await page.goto(incidents);
    await page.getByRole('button', { name: 'Report a signal' }).first().click();
    const form = page.getByRole('dialog', { name: 'Report a signal' });
    await expect(form.getByLabel('Environment observed in')).toHaveValue('');
    await form
      .getByLabel('Title', { exact: true })
      .fill(`Checkout errors ${choice || 'none'} ${run}`);
    await form.getByLabel('Environment observed in').selectOption(choice);
    await form.getByRole('button', { name: 'Report signal' }).click();
    await expect(page).toHaveURL(/\/s\/[0-9a-f-]{36}$/);
    const facts = page.locator('dl.kv').first();
    await expect(facts.locator('dt', { hasText: 'Environment' }).locator('+ dd')).toHaveText(shown);
  }
});
