import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { OIDC } from '../support/env.js';

test('organization directory, workspace navigation and search work on keyboard and narrow screens', async ({
  page,
}) => {
  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    /Your organizations|Create your organization/,
  );

  await page.setViewportSize({ width: 320, height: 720 });
  const create = page.getByRole('button', { name: 'Create another organization' });
  if (await create.isVisible()) await create.click();
  const slug = `navigation-${Date.now().toString(36)}`;
  await page.getByLabel('Organization name').fill(slug);
  await page.getByLabel('URL name').fill(slug);
  await page.getByRole('button', { name: 'Create organization', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: slug })).toBeVisible();
  // Below 640px the people table folds membership under the name instead of a column.
  await expect(page.getByRole('columnheader', { name: 'Role' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'People' })).toContainText('Active · ');
  const tenantUrl = page.url();
  for (const width of [320, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  }

  await page.keyboard.press('Control+k');
  const dialog = page.getByRole('dialog', { name: 'Search or jump to' });
  await expect(dialog.getByRole('option', { name: /Operations/ })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('button', { name: 'Search or jump to…' })).toBeFocused();
  await page.getByRole('button', { name: 'Hide sidebar' }).click();
  await expect(page.getByRole('button', { name: 'Show sidebar' })).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  await page.reload();
  await page.getByRole('button', { name: 'Show sidebar' }).click();

  await page.goto('/');
  const org = page.getByRole('link', { name: new RegExp(slug) });
  await expect(org).toHaveAttribute('href', new URL(tenantUrl).pathname);
  await page.setViewportSize({ width: 320, height: 720 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  const audit = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(audit.violations.map((issue) => issue.id)).toEqual([]);
  await create.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(create).toBeFocused();
});
