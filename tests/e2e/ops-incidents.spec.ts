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

test('OPS-004/006: report an untrusted signal, triage queue, reliability shows n/a', async ({
  page,
}) => {
  await page.goto('/');
  await page.fill('#username', 'alice@alpha.test');
  await page.fill('#password', 'dev-only-Password1!');
  await page.click('#kc-login');
  await expect(page).toHaveURL(atApp);
  const more = page.getByText('Create another organization');
  if (await more.isVisible()) await more.click();
  await page.getByLabel('Organization name').fill(`Ops ${run}`);
  await page.getByLabel('URL name').fill(`ops-${run}`);
  await page.getByRole('button', { name: 'Create organization' }).click();
  // The company form opens in a dialog (docs/design/enterprise-ui.md).
  await page.getByRole('button', { name: /^(Create the first company|New company)$/ }).click();
  await page.getByLabel('Company name').fill('Acme');
  await page.getByLabel('URL name').fill('acme');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect(page).toHaveURL(/\/c\/[0-9a-f-]{36}$/);

  await page
    .getByRole('navigation', { name: 'Company sections' })
    .getByRole('link', { name: 'Incidents' })
    .click();
  await expect(page.getByText('No open signals.')).toBeVisible();
  await a11y(page, 'incidents (empty)');

  // Reported text is untrusted: it is shown as text, never run as markup.
  let dialog = false;
  page.on('dialog', async (d) => {
    dialog = true;
    await d.dismiss();
  });
  const title = `<img src=x onerror=alert(1)> Checkout down ${run}`;
  await page.getByRole('button', { name: 'Report a signal' }).click();
  const form = page.getByRole('dialog', { name: 'Report a signal' });
  await form.getByLabel('Kind', { exact: true }).selectOption('incident');
  await form.getByLabel('Severity', { exact: true }).selectOption('critical');
  await form.getByLabel('Title', { exact: true }).fill(title);
  await form.getByLabel('Details', { exact: true }).fill('<script>alert(2)</script>');
  await form.getByRole('button', { name: 'Report signal' }).click();
  await expect(page).toHaveURL(/\/s\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('heading', { level: 1 })).toContainText(title);
  await expect(page.getByText('<script>alert(2)</script>')).toBeVisible();
  await expect(page.getByText('Unassigned: waiting for triage')).toBeVisible();
  await expect(page.getByText('An incident closes with a verified change record')).toBeVisible();
  expect(dialog).toBe(false);
  await a11y(page, 'signal');

  await page
    .getByRole('navigation', { name: 'Breadcrumb' })
    .getByRole('link', { name: 'Incidents' })
    .click();
  await expect(page).toHaveURL(/\/incidents$/);
  // In the table of open signals and in the triage queue.
  await expect(
    page.getByRole('region', { name: /^Open signals/ }).getByRole('link', { name: title }),
  ).toHaveCount(1);
  await expect(
    page.getByRole('region', { name: /^Waiting for triage/ }).getByRole('link', { name: title }),
  ).toHaveCount(1);

  await page.goto(page.url().replace(/\/c\/.*$/, '/operations'));
  const rel = page.getByRole('region', { name: 'Reliability' });
  await expect(rel).toContainText('Mean time to restore');
  await expect(rel).toContainText('n/a');
  await expect(rel).toContainText('Signals waiting for triage');
});
