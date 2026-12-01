import { atApp, appOrigin } from './origins.js';
import { OIDC } from '../support/env.js';
import { expect, test, type Browser, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const PASSWORD = 'dev-only-Password1!';
const run = Date.now().toString(36);
// Screenshots are test output (gitignored), refreshed on every run.
const shots = 'test-results/screens/m1';

async function login(page: Page, user: string) {
  await page.goto('/');
  await expect(page).toHaveURL((url) => url.href.startsWith(OIDC.issuer + '/'));
  await page.fill('#username', user);
  await page.fill('#password', PASSWORD);
  await page.click('#kc-login');
  await expect(page).toHaveURL(atApp);
}

async function noSeriousA11yIssues(page: Page, where: string) {
  const r = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const serious = r.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  expect(serious.map((v) => `${where}: ${v.id} (${v.nodes.length}) ${v.help}`)).toEqual([]);
}

async function createOrganization(page: Page, name: string, slug: string) {
  const more = page.getByText('Create another organization');
  if (await more.isVisible()) await more.click();
  await page.getByLabel('Organization name').fill(name);
  await page.getByLabel('URL name').fill(slug);
  await page.getByRole('button', { name: 'Create organization' }).click();
  await expect(page).toHaveURL(/\/t\/[0-9a-f-]{36}$/);
  return page.url().split('/t/')[1]!;
}

async function newSession(browser: Browser) {
  const context = await browser.newContext();
  return { context, page: await context.newPage() };
}

test('M1 acceptance journey: login → tenant → company → project → isolation → conflict', async ({
  browser,
}) => {
  // 1-3. Alice signs in through Keycloak and builds Tenant Alpha / Company A / Project A1.
  const a = await newSession(browser);
  await login(a.page, 'alice@alpha.test');
  await noSeriousA11yIssues(a.page, 'home');
  const alphaId = await createOrganization(a.page, `Alpha ${run}`, `alpha-${run}`);
  await expect(a.page.getByRole('heading', { level: 1, name: `Alpha ${run}` })).toBeVisible();
  await expect(a.page.getByRole('button', { name: 'Create the first company' })).toBeVisible();
  await noSeriousA11yIssues(a.page, 'tenant (empty)');

  // Validation errors are explained next to the field, not as a generic failure.
  // The company form opens in a dialog (docs/design/enterprise-ui.md).
  await a.page.getByRole('button', { name: /^(Create the first company|New company)$/ }).click();
  await a.page.getByLabel('Company name').fill('Company A');
  await a.page.getByLabel('URL name').fill('Bad Slug');
  await a.page.getByRole('button', { name: 'Create company' }).click();
  await expect(
    a.page.getByRole('dialog', { name: 'Create the first company' }).getByRole('alert'),
  ).toContainText('Fix the highlighted fields');
  await expect(a.page.getByLabel('URL name')).toHaveAttribute('aria-invalid', 'true');
  await a.page.getByLabel('URL name').fill('company-a');
  await a.page.getByRole('button', { name: 'Create company' }).click();
  await expect(a.page).toHaveURL(new RegExp(`/t/${alphaId}/c/[0-9a-f-]{36}$`));
  const companyUrl = a.page.url();
  const companyId = companyUrl.split('/c/')[1]!;
  await expect(a.page.getByRole('heading', { level: 1, name: 'Company A' })).toBeVisible();
  await expect(a.page.getByText('v1', { exact: true })).toBeVisible();
  await expect(
    a.page.getByRole('navigation', { name: 'Companies' }).getByRole('link', { name: 'Company A' }),
  ).toHaveAttribute('aria-current', 'location');
  await expect(
    a.page.getByRole('navigation', { name: 'Company sections' }).getByRole('link', {
      name: 'Overview',
    }),
  ).toHaveAttribute('aria-current', 'page');

  // The project form opens in a dialog (docs/design/enterprise-ui.md).
  await a.page.getByRole('button', { name: /^(Create the first project|New project)$/ }).click();
  await a.page.getByLabel('Project name').fill('Project A1');
  await a.page.locator('#project-slug').fill('project-a1');
  await a.page.getByLabel('Description').fill('Uses the approved Commerce API');
  await a.page.getByRole('button', { name: 'Create project' }).click();
  await expect(a.page).toHaveURL(new RegExp(`/t/${alphaId}/p/[0-9a-f-]{36}$`));
  const projectId = a.page.url().split('/p/')[1]!;
  await a.page.reload();
  await expect(a.page.getByRole('heading', { level: 1, name: 'Project A1' })).toBeVisible();
  await expect(a.page.getByText('Uses the approved Commerce API')).toBeVisible();
  await noSeriousA11yIssues(a.page, 'project');

  await a.page.goto(companyUrl);
  await expect(a.page.getByRole('link', { name: 'Project A1' })).toBeVisible();
  await noSeriousA11yIssues(a.page, 'company');
  for (const [w, h, n] of [
    [1440, 1000, 'desktop'],
    [390, 844, 'narrow'],
  ] as const) {
    await a.page.setViewportSize({ width: w, height: h });
    await a.page.screenshot({ path: `${shots}/company-${n}.png`, fullPage: true });
  }
  await a.page.setViewportSize({ width: 1280, height: 900 });

  // 7. Stale edit: tab 2 saves after tab 1 → conflict shown, nothing silently overwritten.
  const tab2 = await a.context.newPage();
  await tab2.goto(companyUrl);
  // The edit form opens in a dialog (docs/design/enterprise-ui.md).
  await tab2.getByRole('button', { name: 'Edit company' }).click();
  await a.page.getByRole('button', { name: 'Edit company' }).click();
  await a.page
    .getByLabel('Company name', { exact: true })
    .last()
    .fill('Company A (renamed in tab 1)');
  await a.page.getByRole('button', { name: 'Save changes' }).click();
  await expect(a.page.getByText('Saved as version 2.')).toBeVisible();
  await tab2.locator('#edit-name').fill('Company A (renamed in tab 2)');
  await tab2.getByRole('button', { name: 'Save changes' }).click();
  await expect(
    tab2
      .getByRole('dialog')
      .getByRole('alert')
      .filter({ hasText: 'Someone else changed this company' }),
  ).toBeVisible();
  // The dialog shows their version, so nothing is overwritten unseen.
  await expect(
    tab2.getByRole('dialog').getByText('Company A (renamed in tab 1)').first(),
  ).toBeVisible();
  await tab2.screenshot({ path: `${shots}/conflict-desktop.png`, fullPage: true });
  await noSeriousA11yIssues(tab2, 'conflict');
  await a.page.reload();
  await expect(
    a.page.getByRole('heading', { level: 1, name: 'Company A (renamed in tab 1)' }),
  ).toBeVisible();

  // Sign out ends the session.
  await a.page.getByRole('button', { name: 'Sign out' }).click();
  await expect(a.page).toHaveURL(/\/signed-out/);
  await a.page.goto(companyUrl);
  await expect(a.page).toHaveURL((url) => url.origin === new URL(OIDC.issuer).origin);

  // 4-5. Bob (another tenant) cannot see Alpha's records even with exact URLs.
  const b = await newSession(browser);
  await login(b.page, 'bob@beta.test');
  const betaId = await createOrganization(b.page, `Beta ${run}`, `beta-${run}`);
  await expect(b.page.getByRole('navigation', { name: 'Companies' })).not.toContainText(
    'Company A',
  );
  for (const url of [
    companyUrl,
    `/t/${alphaId}`,
    `/t/${alphaId}/p/${projectId}`,
    `/t/${betaId}/c/${companyId}`,
    `/t/${betaId}/p/${projectId}`,
  ]) {
    await b.page.goto(url);
    await expect(b.page.getByRole('heading', { level: 1, name: 'Not found' }), url).toBeVisible();
    await expect(b.page.getByText('Company A')).toHaveCount(0);
  }
  await noSeriousA11yIssues(b.page, 'not found');
  await b.page.setViewportSize({ width: 390, height: 844 });
  await b.page.goto(`/t/${betaId}`);
  await b.page.screenshot({ path: `${shots}/tenant-empty-narrow.png`, fullPage: true });

  await a.context.close();
  await b.context.close();
});

test('session cookie is httpOnly, sealed, and never exposes tokens to page script', async ({
  browser,
}) => {
  const s = await newSession(browser);
  await login(s.page, 'carol@alpha.test');
  const cookies = await s.context.cookies();
  const session = cookies.filter((c) => c.name.startsWith('aicos_session'));
  expect(session.length).toBeGreaterThan(0);
  for (const c of session) {
    expect(c.httpOnly).toBe(true);
    expect(c.sameSite).toBe('Lax');
    expect(c.value.length).toBeLessThanOrEqual(3800);
    expect(c.value).not.toMatch(/^eyJ[\w-]+\.eyJ/); // not a raw JWT
  }
  expect(await s.page.evaluate(() => document.cookie)).not.toContain('aicos_session');
  const html = await s.page.content();
  expect(html).not.toMatch(/eyJhbGciOi/);
  await s.context.close();
});

test('open redirect via returnTo is neutralized', async ({ page }) => {
  await page.goto('/auth/login?returnTo=//evil.example.com');
  await page.fill('#username', 'carol@alpha.test');
  await page.fill('#password', PASSWORD);
  await page.click('#kc-login');
  await expect(page).toHaveURL(appOrigin + '/');
});
