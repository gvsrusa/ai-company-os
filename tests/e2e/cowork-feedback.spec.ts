import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { apiOrigin as API, atApp } from './origins.js';
import { OIDC } from '../support/env.js';

/**
 * Cowork 27 (ADR-0239) — from a failed page a person opens "Report this problem", writes a
 * report, sees that a pasted token was redacted, reviews the exact payload, and (with no support
 * destination configured on this stack) is told the report stays a draft. Nothing is sent: live
 * delivery is disabled until a support destination is qualified; delivery to a local stand-in is
 * covered by tests/integration/cowork-feedback.api.test.ts. Real stack: Keycloak, BFF, API.
 */
const run = Date.now().toString(36);

async function token(username = 'alice@alpha.test') {
  const res = await fetch(OIDC.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: OIDC.testClientId,
      username,
      password: OIDC.password,
      scope: 'openid',
    }),
  });
  expect(res.ok).toBe(true);
  return ((await res.json()) as { access_token: string }).access_token;
}

test('a person reviews a redacted support report before anything is sent', async ({ page }) => {
  const bearer = await token();
  const call = async (path: string, body: unknown, tenant?: string) => {
    const res = await fetch(`${API}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
        ...(tenant ? { 'X-Tenant-Id': tenant } : {}),
      },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const tenant = await call('/v1/tenants', { slug: `fb-${run}`, name: `Fb ${run}` });
  const company = await call(
    `/v1/tenants/${tenant}/companies`,
    { slug: 'acme', name: 'Acme' },
    tenant,
  );

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);

  // The rail's Account menu leads to the report page of the current company.
  await page.goto(`/t/${tenant}/c/${company}`);
  await page
    .getByRole('navigation', { name: 'Account' })
    .getByRole('link', { name: 'Report a problem' })
    .click();
  await expect(page).toHaveURL(new RegExp(`/c/${company}/feedback$`));
  await expect(page.getByText('This company has no support destination yet')).toBeVisible();

  // Empty list, then a draft with a pasted secret.
  await expect(page.getByText('No reports yet.')).toBeVisible();
  await page.getByLabel('Where it happened').selectOption('tasks');
  await page
    .getByLabel('What went wrong')
    .fill(`Saving a task failed after I pasted token ghp_${'a1B2c3D4'.repeat(5)} into the field.`);
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page).toHaveURL(/\?report=/);
  await expect(page.getByRole('region', { name: 'Removed before review' })).toContainText(
    '[redacted]',
  );
  await expect(page.getByText(/ghp_a1B2/)).toHaveCount(0);

  // Review: the exact payload, and the reason it cannot be sent here.
  await page.getByRole('button', { name: 'Review before sending' }).click();
  await expect(page.getByText(/kept as a draft/).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /^Send to/ })).toHaveCount(0);

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Report a problem' })).toBeVisible();
    await page.screenshot({ path: `test-results/cowork-feedback-${width}.png`, fullPage: true });
  }
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations).toEqual([]);

  // Discard asks first, then keeps only a content-free entry.
  await page.getByRole('button', { name: 'Discard report' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Discard' }).click();
  await expect(page.getByText('Discarded').first()).toBeVisible();

  // Another person's report id is not shown.
  const res = await page.goto(
    `/t/${tenant}/c/${company}/feedback?report=00000000-0000-4000-8000-000000000000`,
  );
  expect(res?.status()).toBe(200);
  await expect(page.getByText(/does not exist or is not yours/)).toBeVisible();
});
