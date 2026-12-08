import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { tokenFor } from '../support/api.js';
import { OIDC } from '../support/env.js';
import { apiOrigin, atApp } from './origins.js';

/**
 * Cowork 14b browser journey (ADR-0228 addendum): search two populated threads, open an old hit
 * outside the newest page with focus on it, go Back to the same results, pin a session, and
 * archive then restore a reviewed group. Records are created through the real API with a real
 * Keycloak token.
 */
const run = Date.now().toString(36);

async function signIn(page: Page, user = 'alice@alpha.test') {
  await page.goto('/');
  await page.fill('#username', user);
  await page.fill('#password', OIDC.password);
  await page.click('#kc-login');
  await expect(page).toHaveURL(atApp);
}

async function call(path: string, init: { method?: string; body?: unknown; h?: object } = {}) {
  const res = await fetch(`${apiOrigin}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${await tokenFor('alice@alpha.test')}`,
      'Content-Type': 'application/json',
      ...init.h,
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const json = res.status === 204 ? null : await res.json();
  if (!res.ok)
    throw new Error(`${init.method ?? 'GET'} ${path}: ${res.status} ${JSON.stringify(json)}`);
  return json;
}

test('search finds an old message, Back keeps results, a reviewed group archives and restores', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `History ${run}`, slug: `history-${run}` },
    })
  ).id as string;
  const h = { 'X-Tenant-Id': tenant };
  const company = (
    await call(`/v1/tenants/${tenant}/companies`, {
      method: 'POST',
      body: { slug: 'acme', name: 'Acme' },
    })
  ).id as string;
  const project = async (slug: string, name: string) =>
    (await call(`/v1/companies/${company}/projects`, { method: 'POST', body: { slug, name }, h }))
      .id as string;
  const session = async (p: string, title: string) =>
    (
      await call(`/v1/projects/${p}/cowork-sessions`, {
        method: 'POST',
        body: { title, clientSessionId: randomUUID() },
        h,
      })
    ).session.id as string;
  const commerce = await project('commerce', 'Commerce');
  const analytics = await project('analytics', 'Analytics');
  const a = await session(commerce, 'Export plan');
  const b = await session(analytics, 'Market sizing');
  // Session a: the match is message #1, followed by 60 more, so it is outside the newest page.
  const say = async (s: string, n: number, body: string) =>
    call(`/v1/cowork-sessions/${s}/messages`, {
      method: 'POST',
      body: { clientMessageId: randomUUID(), expectedRevision: n, body },
      h,
    });
  await say(a, 0, 'The tariff schedule for Brazil changes in March');
  for (let i = 1; i <= 60; i++) await say(a, i, `Commerce note ${i}`);
  await say(b, 0, 'Tariff exposure is small for analytics');

  await signIn(page);
  const base = `/t/${tenant}/c/${company}/cowork/sessions`;
  await page.goto(base);
  await page.getByLabel('Words to find').fill('tariff');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  const hits = page.getByRole('list', { name: 'Matching messages' });
  await expect(hits.getByRole('link')).toHaveCount(2);
  expect(
    (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze()).violations,
  ).toEqual([]);

  // The old hit opens its own window with that exact message focused.
  await hits.getByRole('link', { name: /Brazil/ }).click();
  const found = page.locator('li[aria-current="true"]');
  await expect(found).toContainText('The tariff schedule for Brazil');
  await expect(found).toBeFocused();
  await page.goBack();
  await expect(page.getByLabel('Words to find')).toHaveValue('tariff');
  await expect(hits.getByRole('link')).toHaveCount(2);

  // Pins are the viewer's own and survive reload.
  await page.goto(base);
  await page.getByRole('button', { name: 'Pin Market sizing' }).click();
  // Reload only once the pin is recorded, or the reload races the server action.
  await expect(page.getByRole('button', { name: 'Unpin Market sizing' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('list', { name: /Pinned sessions/ })).toContainText('Market sizing');

  // A group, archived after review, then restored after review.
  const group = (
    await call(`/v1/companies/${company}/cowork-session-groups`, {
      method: 'POST',
      body: { name: 'Q2 trade', clientGroupId: randomUUID(), sessionIds: [a, b] },
      h,
    })
  ).group.id as string;
  await page.goto(`${base}/review?action=archive&group=${group}`);
  await expect(page.getByRole('list', { name: 'Sessions this changes' })).toContainText(
    'Export plan',
  );
  await page.getByRole('button', { name: 'Archive these 2 sessions' }).click();
  await expect(page).toHaveURL(/view=archived/);
  await expect(page.getByText('Export plan').first()).toBeVisible();
  await page.goto(`${base}/review?action=restore&group=${group}`);
  await page.getByRole('button', { name: 'Restore these 2 sessions' }).click();
  await expect(page.getByRole('heading', { name: 'Commerce' })).toBeVisible();
});
