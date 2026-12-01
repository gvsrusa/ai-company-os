import { atApp } from './origins.js';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const run = Date.now().toString(36);
const contract = readFileSync('tests/fixtures/commerce-orders.v1.openapi.json', 'utf8');
// Screenshots are test output (gitignored), refreshed on every run.
const shots = 'test-results/screens/m2';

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

/** Open the dialog or drawer behind the button named `scope` and fill its form. */
async function fill(page: Page, scope: string, values: Record<string, string>) {
  await page.getByRole('button', { name: scope, exact: true }).click();
  const section = page.getByRole('dialog', { name: scope });
  for (const [label, value] of Object.entries(values))
    await section.getByLabel(label, { exact: true }).fill(value);
  return section;
}

test('M2: register two products, publish a contract, record a consumer, discover it', async ({
  page,
}) => {
  await page.goto('/');
  await page.fill('#username', 'alice@alpha.test');
  await page.fill('#password', 'dev-only-Password1!');
  await page.click('#kc-login');
  await expect(page).toHaveURL(atApp);

  // Organization → company → two owning projects.
  const more = page.getByText('Create another organization');
  if (await more.isVisible()) await more.click();
  await page.getByLabel('Organization name').fill(`Catalog ${run}`);
  await page.getByLabel('URL name').fill(`catalog-${run}`);
  await page.getByRole('button', { name: 'Create organization' }).click();
  // The company form opens in a dialog (docs/design/enterprise-ui.md).
  await page.getByRole('button', { name: /^(Create the first company|New company)$/ }).click();
  await page.getByLabel('Company name').fill('Acme');
  await page.getByLabel('URL name').fill('acme');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect(page).toHaveURL(/\/c\/[0-9a-f-]{36}$/);
  for (const [name, slug] of [
    ['Commerce', 'commerce'],
    ['Analytics', 'analytics'],
  ]) {
    // The project form opens in a dialog (docs/design/enterprise-ui.md).
    await page.getByRole('button', { name: /^(Create the first project|New project)$/ }).click();
    await page.getByLabel('Project name').fill(name!);
    await page.locator('#project-slug').fill(slug!);
    await page.getByRole('button', { name: 'Create project' }).click();
    await expect(page).toHaveURL(/\/p\/[0-9a-f-]{36}$/);
    await page.goBack();
    await page.reload();
  }

  // Portfolio: products and applications.
  if ((await page.locator('details.rail-more[open]').count()) === 0)
    await page.getByText('More sections').click();
  await page
    .getByRole('navigation', { name: 'Company sections' })
    .getByRole('link', { name: 'Portfolio' })
    .click();
  await expect(page.getByText('No applications registered yet.')).toBeVisible();
  await a11y(page, 'portfolio (empty)');
  for (const [name, slug] of [
    ['Commerce', 'commerce'],
    ['Customer Insights', 'insights'],
  ]) {
    await fill(page, 'New product', { 'Product name': name!, 'URL name': slug! });
    await page.getByRole('button', { name: 'Add product' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Products' })).toContainText(name!);
  }
  const register = async (name: string, slug: string, product: string, project: string) => {
    const s = await fill(page, 'Register an application', {
      'Application name': name,
      'URL name': slug,
    });
    await s.getByLabel('Product').selectOption({ label: product });
    await s.getByLabel('Owning project').selectOption({ label: project });
    await page.getByRole('button', { name: 'Register application' }).click();
    await expect(page).toHaveURL(/\/a\/[0-9a-f-]{36}$/);
    return page.url();
  };
  const analyticsUrl = await register(
    'Analytics Service',
    'analytics',
    'Customer Insights',
    'Analytics',
  );
  await page.goBack();
  await page.reload();
  const commerceUrl = await register('Commerce API', 'commerce-api', 'Commerce', 'Commerce');

  // Repository registration is honest about verification.
  await page
    .getByRole('navigation', { name: 'Application sections' })
    .getByRole('link', { name: /^Repositories/ })
    .click();
  await expect(page).toHaveURL(/\?tab=repositories$/);
  const repo = await fill(page, 'Register repository', {
    'GitHub repository URL': 'https://github.com/acme-demo/commerce-api',
  });
  await repo.getByRole('button', { name: 'Register repository' }).click();
  await expect(
    page.getByText('Unverified: registered by hand, not yet checked against GitHub'),
  ).toBeVisible();

  // Interface + contract publication.
  await page
    .getByRole('navigation', { name: 'Application sections' })
    .getByRole('link', { name: /^Interfaces/ })
    .click();
  await expect(page).toHaveURL(/\/a\/[0-9a-f-]{36}$/);
  await fill(page, 'New interface', { 'Interface name': 'Orders API', 'URL name': 'orders' });
  await page.getByRole('button', { name: 'Create interface' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Orders API' })).toBeVisible();
  const pub = await fill(page, 'Publish a version', {
    Version: '1.0.0',
    'Required scopes': 'orders.read',
  });
  await pub.getByLabel('OpenAPI document (JSON)').fill('{ not json');
  await page.getByRole('button', { name: 'Publish version' }).click();
  await expect(pub.getByRole('alert')).toContainText('not valid JSON');
  await pub.getByLabel('OpenAPI document (JSON)').fill(contract);
  await page.getByRole('button', { name: 'Publish version' }).click();
  // The drawer closes on success and the message is a toast.
  await expect(page.getByText(/Published version 1\.0\.0 \(sha256:/)).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('region', { name: 'Operations in 1.0.0' })).toContainText(
    '/orders/{orderId}',
  );
  await a11y(page, 'interface');
  await page.screenshot({ path: `${shots}/interface-desktop.png`, fullPage: true });

  // Record the analytics service as a declared consumer.
  await page.getByRole('button', { name: 'Record a consumer' }).click();
  const rec = page.getByRole('dialog', { name: 'Record a consumer' });
  await rec.getByLabel('Consuming application').selectOption({ label: 'Analytics Service' });
  await rec.getByRole('button', { name: 'Record consumer' }).click();
  await expect(
    page.getByText(/Recorded Analytics Service as a declared consumer of 1\.0\.0/),
  ).toBeVisible();

  // Removing a published operation affects the pinned consumer. Simulating is read-only;
  // recording the same candidate persists a reviewable migration plan.
  const candidate = JSON.parse(contract) as { paths: Record<string, unknown> };
  delete candidate.paths['/orders/{orderId}'];
  const candidateJson = JSON.stringify(candidate);
  await page.getByRole('link', { name: 'Change proposals' }).click();
  const simulation = page.getByRole('region', { name: 'Simulate a change' });
  await simulation.getByLabel('Candidate contract (JSON)').fill(candidateJson);
  await simulation.getByRole('button', { name: 'Simulate impact' }).click();
  await expect(simulation).toContainText('breaking versus 1.0.0');
  await expect(simulation).toContainText('1 known consumer(s) (staging: 1)');
  const proposals = page.getByRole('region', { name: /^Proposed contract changes/ });
  await expect(proposals.getByRole('article')).toHaveCount(0);
  const assessment = await fill(page, 'Assess a new contract', {
    'Candidate version': '2.0.0',
    'Candidate contract (JSON)': candidateJson,
  });
  await assessment.getByRole('button', { name: 'Assess impact' }).click();
  await expect(assessment).toHaveCount(0);
  await page.reload();
  const proposal = proposals.getByRole('article');
  await expect(proposal).toContainText('1.0.0 → 2.0.0: Breaking');
  await expect(proposal).toContainText('Analytics Service');
  await expect(proposal.getByRole('link', { name: /Migration plan/ })).toBeVisible();

  // Discovery from the consumer side.
  await page.goto(`${analyticsUrl}?tab=dependencies`);
  await expect(page.getByRole('region', { name: /^Depends on/ })).toContainText(
    'Commerce API: Orders API 1.0.0 in staging',
  );
  await page.goto(`${commerceUrl}?tab=dependencies`);
  await expect(page.getByRole('region', { name: /^Known consumers/ })).toContainText(
    'Analytics Service uses Orders API 1.0.0 in staging',
  );
  // Releases (LIF-009): honest empty states until builds and deployments are recorded.
  await expect(page.getByRole('region', { name: /^Known consumers/ })).toContainText(
    'Declared by a person',
  );
  await a11y(page, 'application (dependencies)');
  await page.goto(`${commerceUrl}?tab=releases`);
  const releases = page.getByRole('region', { name: 'Releases' });
  await expect(releases).toContainText('No deployments recorded.');
  await expect(releases).toContainText('No builds recorded.');
  await a11y(page, 'application');
  await page.screenshot({ path: `${shots}/application-desktop.png`, fullPage: true });

  await page.getByRole('link', { name: 'Portfolio' }).first().click();
  await expect(page).toHaveURL(/\/portfolio$/);
  if ((await page.locator('details.rail-more[open]').count()) === 0)
    await page.getByText('More sections').click();
  await page
    .getByRole('navigation', { name: 'Company sections' })
    .getByRole('link', { name: 'Find an API' })
    .click();
  await page.getByLabel('Find an application, API operation or data asset').fill('getOrder');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  const results = page.getByRole('region', { name: /result/ });
  await expect(results).toContainText('GET /orders/{orderId}');
  await expect(results).toContainText('Commerce API');
  await expect(results).toContainText('No match does not prove');
  await a11y(page, 'search');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${shots}/search-narrow.png`, fullPage: true });
});
