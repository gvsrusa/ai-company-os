import { expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { apiOrigin as API, atApp } from './origins.js';
import { OIDC } from '../support/env.js';

/**
 * Cowork 21b e2e journey shared by the Slack, Discord and WeCom qualification specs: an owner
 * opens one provider and reads one evidence row per operation — the stand-in suite result
 * (never qualifying), the blocked live run with its missing prerequisite, and what invalidates
 * the evidence. Real stack (Keycloak through the UI and BFF, the API); no provider is contacted.
 */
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

export async function reviewProviderEvidence(
  page: Page,
  provider: 'slack' | 'discord' | 'wecom',
  heading: string,
  needs: string,
) {
  const run = `${provider}-${Date.now().toString(36)}`;
  const bearer = await token();
  let tenant = '';
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...(tenant ? { 'X-Tenant-Id': tenant } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return (await res.json()) as { id: string };
  };
  tenant = (await call('POST', '/v1/tenants', { slug: `q-${run}`, name: `Q ${run}` })).id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);

  await page.goto(`/t/${tenant}/c/${company}/integrations/channels/adapters/${provider}`);
  await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
  const table = page.getByRole('table', { name: 'Qualification records' });
  await expect(table.getByRole('columnheader', { name: 'Evidence' })).toBeVisible();
  await expect(table.getByRole('row')).toHaveCount(7);
  await expect(table.getByText('Qualified', { exact: true })).toHaveCount(0);
  await expect(table.getByText(`Live run blocked: needs ${needs}.`)).toHaveCount(4);
  await expect(
    table.getByText('Live run blocked: needs return custody that can represent this provider.'),
  ).toHaveCount(2);
  await expect(
    table.getByText(/^Stand-in suite passed on \d{4}-\d{2}-\d{2}; does not qualify\.$/),
  ).toHaveCount(4);
  await expect(table.getByText(/^Invalidated when the provider account changes/)).toHaveCount(6);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  // Narrow viewport: the table scrolls within its region rather than the page.
  await page.setViewportSize({ width: 375, height: 800 });
  await expect(table.getByRole('columnheader', { name: 'Evidence' })).toBeAttached();
}
