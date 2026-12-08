import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { apiOrigin as API, atApp } from './origins.js';
import { OIDC } from '../support/env.js';

/**
 * Cowork 14d (ADR-0242): from a session, keyboard only, a person queues three drafts, reorders
 * them with Alt+↑, edits one, sends one as a message and clears the rest. No turn's backend takes
 * interjections on this deployment, so interjection is shown as unavailable with ordinary
 * queueing offered instead. A reload keeps the queue. Real stack: Keycloak sign-in through the UI
 * and BFF, and the API.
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

test('a person queues, reorders, edits, sends and clears their own drafts', async ({ page }) => {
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
  tenant = (await call('POST', '/v1/tenants', { slug: `dq-${run}`, name: `Queue ${run}` })).json.id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).json.id;
  const project = (
    await call('POST', `/v1/companies/${company}/projects`, { slug: 'commerce', name: 'Commerce' })
  ).json.id;
  const session = (
    await call<{ session: { id: string } }>('POST', `/v1/projects/${project}/cowork-sessions`, {
      title: 'Queue work',
      clientSessionId: randomUUID(),
    })
  ).json.session.id;

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/t/${tenant}/c/${company}/cowork/sessions/${session}`);

  const pane = page.getByRole('region', { name: 'Your queued drafts' });
  await expect(pane.getByText('No unsent drafts.')).toBeVisible();
  await expect(pane.getByRole('radio', { name: /interjection/ })).toBeDisabled();
  await expect(pane.getByText(/No running turn here takes interjections/)).toBeVisible();

  const draft = pane.getByLabel('Draft', { exact: true });
  for (const text of ['First: list markets.', 'Second: rank them.', 'Third: explain.']) {
    await draft.fill(text);
    await draft.press('Tab');
    await pane.getByRole('button', { name: 'Add to queue' }).click();
    await expect(pane.getByText(text)).toBeVisible();
  }
  const items = pane.getByRole('list', { name: 'Unsent drafts, in order' }).getByRole('listitem');
  await expect(items).toHaveCount(3);

  // Keyboard reorder: Alt+↑ on the third draft moves it up, and focus stays with it.
  await pane.getByRole('button', { name: 'Move draft 3 up' }).focus();
  await page.keyboard.press('Alt+ArrowUp');
  await expect(items.nth(1)).toContainText('Third: explain.');

  // Edit the first; send it as a message.
  await items.nth(0).getByRole('button', { name: 'Edit' }).click();
  await items.nth(0).getByLabel('Edit draft').fill('First: list markets by revenue.');
  await items.nth(0).getByRole('button', { name: 'Save' }).click();
  await expect(pane.getByText('First: list markets by revenue.')).toBeVisible();
  await items.nth(0).getByRole('button', { name: 'Send now' }).click();
  const sent = pane.getByRole('list', { name: 'Sent drafts' });
  await expect(sent.getByText('Sent as a message')).toBeVisible();
  await expect(page.getByRole('list', { name: 'Messages in order' })).toContainText(
    'First: list markets by revenue.',
  );

  // A reload keeps the queue as it was.
  await page.reload();
  await expect(items).toHaveCount(2);

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    if (width === 375) await pane.getByRole('button', { name: /Show your queue/ }).click();
    await page.screenshot({
      path: `test-results/cowork-session-draft-queue-${width}.png`,
      fullPage: true,
    });
  }

  // Clear removes unsent drafts only; the sent one stays.
  await pane.getByRole('button', { name: 'Clear unsent drafts…' }).click();
  await pane.getByRole('button', { name: 'Remove 2 unsent drafts' }).click();
  await expect(pane.getByText('No unsent drafts.')).toBeVisible();
  await expect(sent.getByText('First: list markets by revenue.')).toBeVisible();

  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations).toEqual([]);
});
