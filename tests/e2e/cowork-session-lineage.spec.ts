import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { apiOrigin as API, atApp } from './origins.js';
import { OIDC } from '../support/env.js';

/**
 * Cowork 14f (ADR-0244): from a conversation, keyboard only, a person forks at the second message
 * into a private child that ends there, then shares part of a message into another conversation
 * of the project with @@: they trim the text, review exactly it and who reads it, and share it
 * once. Both ends then show where it came from. Real stack: Keycloak sign-in through the UI and
 * BFF, and the API.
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

test('a person forks at a message and shares one excerpt into another conversation', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const bearer = await token();
  let tenant = '';
  const call = async <T = { id: string }>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: T }> => {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...(tenant ? { 'X-Tenant-Id': tenant } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json().catch(() => null)) as T };
  };
  tenant = (await call('POST', '/v1/tenants', { slug: `ln-${run}`, name: `Lineage ${run}` })).json
    .id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).json.id;
  const project = (
    await call('POST', `/v1/companies/${company}/projects`, { slug: 'commerce', name: 'Commerce' })
  ).json.id;
  const open = async (title: string) =>
    (
      await call<{ session: { id: string } }>('POST', `/v1/projects/${project}/cowork-sessions`, {
        title,
        clientSessionId: randomUUID(),
      })
    ).json.session.id;
  const source = await open('Pricing');
  const target = await open('Launch notes');
  let rev = 0;
  for (const body of ['Prices go up in May.', 'Keep the starter plan at 9 dollars.', 'Later.'])
    expect(
      (
        await call('POST', `/v1/cowork-sessions/${source}/messages`, {
          clientMessageId: randomUUID(),
          expectedRevision: rev++,
          body,
          references: [],
        })
      ).status,
    ).toBe(201);

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);
  await page.setViewportSize({ width: 1440, height: 900 });
  const base = `/t/${tenant}/c/${company}/cowork/sessions`;
  await page.goto(`${base}/${source}`);

  // Fork at message #2.
  const messages = page.getByRole('list', { name: 'Messages in order' }).getByRole('listitem');
  await messages.nth(1).getByRole('link', { name: 'Fork from here' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Fork this conversation here' })).toBeVisible();
  await expect(page.getByRole('group', { name: 'What the fork copies' })).toContainText('2');
  await page.getByLabel('Title of the new conversation').fill('Pricing, starter only');
  await page.getByRole('button', { name: 'Fork into a private conversation' }).press('Enter');
  await expect(page.getByRole('heading', { name: 'Pricing, starter only' })).toBeVisible();
  await expect(page.getByRole('note')).toContainText('Forked from “Pricing” at message #2');
  await expect(messages).toHaveCount(2);

  // @@: share part of message #2 into "Launch notes".
  await page.goto(`${base}/${source}`);
  await messages.nth(1).getByRole('link', { name: 'Share an excerpt (@@)' }).click();
  await page.getByLabel('Share into').selectOption({ label: 'Launch notes' });
  await page.getByLabel(/Text to share/).fill('starter plan at 9 dollars');
  await page.getByRole('button', { name: 'Review what will be shared' }).click();
  const review = page.getByRole('region', { name: 'What will be shared' });
  await expect(review).toContainText('starter plan at 9 dollars');
  await review.getByRole('button', { name: 'Share exactly this' }).click();
  await expect(page.getByText(/Shared once/)).toBeVisible();

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({
      path: `test-results/cowork-session-lineage-${width}.png`,
      fullPage: true,
    });
  }

  await page.goto(`${base}/${target}`);
  await expect(page.getByText('Shared here from “Pricing”')).toBeVisible();
  // A delivered excerpt cannot be shared onward.
  await expect(page.getByRole('link', { name: 'Share an excerpt (@@)' })).toHaveCount(0);
  await page.goto(`${base}/${source}`);
  await expect(page.getByText('Shared to “Launch notes”')).toBeVisible();

  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations).toEqual([]);
});
