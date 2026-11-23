import { readFileSync } from 'node:fs';
import { expect, test, type Browser, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { OIDC } from '../support/env.js';

/**
 * M5/M6 browser journey: a consumer-team member asks the owning team for a missing capability
 * through the UI; the owner finds it in the approval center and triages and accepts it; the
 * operations page shows the audit trail. Catalog arrangement goes through the public API with
 * real Keycloak tokens (test-only direct-grant client); every decision is made in the browser.
 */
const API = 'http://127.0.0.1:4000';
const run = Date.now().toString(36);
const shots = 'docs/design/m6-screens';

async function token(user: string) {
  const r = await fetch(OIDC.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: OIDC.testClientId,
      username: user,
      password: OIDC.password,
      scope: 'openid',
    }),
  });
  return ((await r.json()) as { access_token: string }).access_token;
}
const caller = (tok: string, tenant?: string) => async (path: string, body?: unknown) => {
  const r = await fetch(`${API}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${tok}`,
      'content-type': 'application/json',
      ...(tenant ? { 'x-tenant-id': tenant } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await r.json()) as { id: string; code: string };
  if (r.status >= 300) throw new Error(`${path} → ${r.status} ${JSON.stringify(json)}`);
  return json;
};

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
async function login(browser: Browser, user: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('/');
  await page.fill('#username', user);
  await page.fill('#password', 'dev-only-Password1!');
  await page.click('#kc-login');
  await expect(page).toHaveURL(/localhost:3000\//);
  return { context, page };
}

test('M5/M6: capability request raised by a consumer, decided by the owner through the approval center', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  // ---- Arrange through the API: organization, a member, two teams, two applications.
  const alice = await token('alice@alpha.test');
  const dave = await token('dave@alpha.test');
  const tenant = (
    await caller(alice)('/v1/tenants', { slug: `reuse-${run}`, name: `Reuse ${run}` })
  ).id;
  const a = caller(alice, tenant);
  const inv = await caller(alice)(`/v1/tenants/${tenant}/invitations`, { role: 'member' });
  await caller(dave)('/v1/invitations/redeem', { code: inv.code });
  const company = (
    await caller(alice)(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;
  const commerce = (
    await a(`/v1/companies/${company}/projects`, { slug: 'commerce', name: 'Commerce' })
  ).id;
  const analytics = (
    await a(`/v1/companies/${company}/projects`, { slug: 'analytics', name: 'Analytics' })
  ).id;
  const product = (await a(`/v1/companies/${company}/products`, { slug: 'shop', name: 'Shop' })).id;
  const commerceApp = (
    await a(`/v1/companies/${company}/applications`, {
      slug: 'commerce-api',
      name: 'Commerce API',
      productId: product,
      owningProjectId: commerce,
    })
  ).id;
  await a(`/v1/companies/${company}/applications`, {
    slug: 'analytics',
    name: 'Analytics Service',
    productId: product,
    owningProjectId: analytics,
  });
  const iface = (
    await a(`/v1/applications/${commerceApp}/interfaces`, { slug: 'orders', name: 'Orders API' })
  ).id;
  const contract = JSON.parse(
    readFileSync(new URL('../fixtures/commerce-orders.v1.openapi.json', import.meta.url), 'utf8'),
  );
  await a(`/v1/interfaces/${iface}/versions`, {
    semanticVersion: '1.0.0',
    environments: ['staging'],
    requiredScopes: [],
    contract,
  });
  const base = `/t/${tenant}`;

  // ---- Dave (consumer team member) raises the request in the browser.
  const { context: daveCtx, page: dp } = await login(browser, 'dave@alpha.test');
  await dp.goto(`${base}/c/${company}/requests`);
  await expect(dp.getByRole('heading', { name: 'Capability requests' })).toBeVisible();
  await a11y(dp, 'requests');
  await dp.getByRole('button', { name: 'Ask another team' }).click();
  const form = dp.getByRole('dialog', { name: 'Ask another team for a capability' });
  await form.getByLabel('Your project').selectOption({ label: 'Analytics' });
  await form.getByLabel('Your application').selectOption({ label: 'Analytics Service' });
  await form
    .getByLabel('Application that should provide it')
    .selectOption({ label: 'Commerce API' });
  await form.getByLabel('What you need').fill('Refund totals per order');
  await form.getByLabel('Outcome').fill('Insights can show net revenue per order.');
  await form.getByLabel('Acceptance criteria').fill('Order responses include refundedCents');
  await form
    .getByLabel('Why the current interface is not enough')
    .fill('Orders API 1.0.0 has no refund fields.');
  await form.getByRole('button', { name: 'Send request' }).click();
  await expect(dp).toHaveURL(/\/cr\/[0-9a-f-]{36}$/);
  await expect(dp.getByRole('heading', { name: 'Refund totals per order' })).toBeVisible();
  await expect(dp.getByText('Submitted', { exact: true }).first()).toBeVisible();
  const requestUrl = dp.url();
  await a11y(dp, 'request');
  await dp.screenshot({ path: `${shots}/capability-request-submitted.png`, fullPage: true });

  // Dave cannot take the provider's decisions.
  await dp
    .getByRole('region', { name: 'Next step' })
    .getByLabel('Step', { exact: true })
    .selectOption({ label: 'Start triage' });
  await dp.getByRole('region', { name: 'Next step' }).getByLabel('Reason').fill('self-triage');
  await dp.getByRole('button', { name: 'Record step' }).click();
  await expect(dp.getByRole('region', { name: 'Next step' }).getByRole('alert')).toContainText(
    /owner or admin/i,
  );

  // ---- Alice finds it in the approval center and decides.
  const { context: aliceCtx, page: ap } = await login(browser, 'alice@alpha.test');
  await ap.goto(`${base}/approvals`);
  const yours = ap.getByRole('region', { name: 'Waiting for you' });
  await expect(yours.getByRole('link', { name: 'Refund totals per order' })).toBeVisible();
  await a11y(ap, 'approvals');
  await ap.screenshot({ path: `${shots}/approvals.png`, fullPage: true });
  await yours.getByRole('link', { name: 'Refund totals per order' }).click();
  await expect(ap).toHaveURL(requestUrl);
  for (const [step, next] of [
    ['Start triage', 'Triage'],
    ['Accept and create provider task', 'Accepted'],
  ] as const) {
    await ap
      .getByRole('region', { name: 'Next step' })
      .getByLabel('Step', { exact: true })
      .selectOption({ label: step });
    await ap
      .getByRole('region', { name: 'Next step' })
      .getByLabel('Reason')
      .fill(`${step} — owner decision`);
    await ap.getByRole('button', { name: 'Record step' }).click();
    await expect(ap.getByRole('region', { name: 'Next step' }).getByRole('status')).toContainText(
      `now ${next.toLowerCase()}`,
    );
    await ap.reload();
  }
  await expect(ap.getByRole('link', { name: 'Open task' })).toBeVisible();
  await expect(ap.getByRole('region', { name: 'History' })).toContainText('Accepted');

  // ---- Operations: the audit trail records each step.
  await ap.goto(`${base}/operations?tab=audit`);
  await expect(ap.getByRole('region', { name: 'Audit trail' })).toContainText(
    'capability_request.accepted',
  );
  await a11y(ap, 'operations');
  await ap.setViewportSize({ width: 390, height: 844 });
  await ap.screenshot({ path: `${shots}/operations-narrow.png`, fullPage: true });

  await daveCtx.close();
  await aliceCtx.close();
});
