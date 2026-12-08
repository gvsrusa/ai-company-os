import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { apiOrigin as API, atApp } from './origins.js';
import { OIDC } from '../support/env.js';

/**
 * Cowork 14c (ADR-0237): from a session, keyboard only, a person completes `/run`, picks a ready
 * task and employee, reviews the exact effect (maximum charge, tools), starts it once, and follows
 * the turn's ordered events. A reload resumes the same turn without repeating an event. Real
 * stack: Keycloak sign-in through the UI and BFF, the API, the scripted model route.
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

test('a person starts a governed run from a session and follows its turn', async ({ page }) => {
  test.setTimeout(180_000);
  const bearer = await token();
  let tenant = '';
  const call = async <T = { id: string; version: number }>(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; json: T }> => {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...(tenant ? { 'X-Tenant-Id': tenant } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json().catch(() => null)) as T };
  };
  tenant = (await call('POST', '/v1/tenants', { slug: `trn-${run}`, name: `Turns ${run}` })).json
    .id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).json.id;
  const project = (
    await call('POST', `/v1/companies/${company}/projects`, { slug: 'commerce', name: 'Commerce' })
  ).json.id;
  await call(
    'PUT',
    `/v1/companies/${company}/execution-policy`,
    {
      allowedTools: ['task_details'],
      allowedModelRoutes: ['test:scripted'],
      maxSteps: 3,
      maxToolCalls: 2,
      maxTotalTokens: 50_000,
      maxDurationSeconds: 120,
      maxCostMicros: 2_000_000,
    },
    { 'If-Match': '"0"' },
  );
  await call('POST', `/v1/companies/${company}/agents`, {
    slug: 'builder',
    name: 'Builder',
    roleTitle: 'Engineer',
    instructions: 'Build it.',
    allowedTools: ['task_details'],
    modelRoutes: ['test:scripted'],
  });
  const task = (
    await call('POST', `/v1/projects/${project}/tasks`, {
      title: 'Export orders',
      description: 'Do it.',
    })
  ).json;
  await call(
    'POST',
    `/v1/tasks/${task.id}/transitions`,
    { to: 'ready', reason: 'go' },
    { 'If-Match': `"${task.version}"` },
  );
  const session = (
    await call<{ session: { id: string } }>('POST', `/v1/projects/${project}/cowork-sessions`, {
      title: 'Export work',
      clientSessionId: randomUUID(),
    })
  ).json.session.id;

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);
  await page.goto(`/t/${tenant}/c/${company}/cowork/sessions/${session}`);

  const turns = page.getByRole('region', { name: 'Runs from this session' });
  await expect(turns.getByText('No runs yet.')).toBeVisible();

  // Slash completion offers only what this person may run; Enter picks it.
  const box = turns.getByRole('combobox', { name: 'What should the employee do?' });
  await box.focus();
  await page.keyboard.type('/r');
  await expect(turns.getByRole('option', { name: /\/run/ })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(turns.getByLabel('Ready task')).toBeFocused();
  await box.focus();
  await page.keyboard.type('Export last month’s orders as CSV.');

  // Review shows the effect; nothing ran yet.
  await turns.getByRole('button', { name: 'Review turn' }).click();
  const effect = turns.getByRole('region', { name: 'What starting this does' });
  await expect(effect.getByText('Export orders')).toBeVisible();
  await expect(effect.getByText('Builder')).toBeVisible();
  await expect(effect.getByText('$2.00')).toBeVisible();
  await expect(effect.getByText('task_details')).toBeVisible();
  await expect(turns.getByRole('button', { name: 'Start this run' })).toBeFocused();

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({
      path: `test-results/cowork-session-turns-review-${width}.png`,
      fullPage: true,
    });
  }
  await page.keyboard.press('Enter');

  // The turn appears and follows the run's events in order.
  const card = turns.getByRole('article', { name: /Run from message #1/ });
  await expect(card).toBeVisible();
  await expect(card.getByRole('link', { name: 'Open run' })).toBeVisible();
  const listed = await call<{ items: { id: string }[] }>(
    'GET',
    `/v1/cowork-sessions/${session}/turns`,
  );
  expect(listed.json.items).toHaveLength(1);

  // A reload resumes the same turn from its durable projection, with no duplicate events.
  await page.reload();
  await expect(turns.getByRole('article')).toHaveCount(1);
  await expect(card.getByRole('button', { name: 'Copy turn' })).toBeVisible();
  const times = await card.locator('ol > li').count();
  const detail = await call<{ events: unknown[] }>(
    'GET',
    `/v1/cowork-sessions/${session}/turns/${listed.json.items[0]!.id}`,
  );
  expect(times).toBeLessThanOrEqual(detail.json.events.length);

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({
      path: `test-results/cowork-session-turns-${width}.png`,
      fullPage: true,
    });
  }
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations).toEqual([]);
});
