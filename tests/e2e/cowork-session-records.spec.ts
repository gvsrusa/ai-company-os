import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { tokenFor } from '../support/api.js';
import { OIDC } from '../support/env.js';
import { apiOrigin, atApp } from './origins.js';

/**
 * Cowork 14 browser journey (ADR-0228): start two sessions with similar titles in two projects,
 * switch between them by deep link, recover a stale draft into one message after reading what
 * arrived, and see folder attachments honestly unavailable. Records are created through the real
 * API with a real Keycloak token; the "other tab" is a real API append.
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

test('two project sessions resume independently and a stale draft sends once', async ({ page }) => {
  test.setTimeout(180_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Sessions ${run}`, slug: `sessions-${run}` },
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
    (
      await call(`/v1/companies/${company}/projects`, {
        method: 'POST',
        body: { slug, name },
        h,
      })
    ).id as string;
  const commerce = await project('commerce', 'Commerce');
  const analytics = await project('analytics', 'Analytics');
  await call(`/v1/projects/${commerce}/tasks`, {
    method: 'POST',
    body: { title: 'Rank export markets' },
    h,
  });
  const session = async (p: string, title: string) =>
    (
      await call(`/v1/projects/${p}/cowork-sessions`, {
        method: 'POST',
        body: { title, clientSessionId: randomUUID() },
        h,
      })
    ).session.id as string;
  const a = await session(commerce, 'Export plan');
  const b = await session(analytics, 'Export plan');
  await call(`/v1/cowork-sessions/${a}/messages`, {
    method: 'POST',
    body: { clientMessageId: randomUUID(), expectedRevision: 0, body: 'Commerce first note' },
    h,
  });
  await call(`/v1/cowork-sessions/${b}/messages`, {
    method: 'POST',
    body: { clientMessageId: randomUUID(), expectedRevision: 0, body: 'Analytics first note' },
    h,
  });

  await signIn(page);
  const base = `/t/${tenant}/c/${company}/cowork/sessions`;
  await page.goto(`/t/${tenant}/c/${company}/cowork`);
  await page.getByRole('link', { name: 'Sessions', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${base}$`));
  await expect(page.getByRole('heading', { name: 'Commerce' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Analytics' })).toBeVisible();

  // Deep links restore only their own history.
  await page.goto(`${base}/${a}`);
  const history = page.getByRole('list', { name: 'Messages in order' });
  await expect(history).toContainText('Commerce first note');
  await expect(history).not.toContainText('Analytics first note');
  await expect(page.getByText(/Folders: No private folder path is qualified/)).toBeVisible();
  // The other session in the pane: its first link is the pane title (the sessions index), and
  // the open session is marked current.
  await page
    .getByRole('navigation', { name: /recent sessions/ })
    .locator('a:not([aria-current])')
    .filter({ hasText: 'Export plan' })
    .click();
  await expect(page.getByRole('list', { name: 'Messages in order' })).toContainText(
    'Analytics first note',
  );

  // Write, save a draft, let another tab append, then send: the person sees the new message and
  // sends deliberately; exactly one copy is recorded.
  await page.goto(`${base}/${a}`);
  await page.getByLabel('Message', { exact: true }).fill('My considered reply');
  await page.getByLabel(/Task: Rank export markets/).check();
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByText('Draft saved.')).toBeVisible();
  await call(`/v1/cowork-sessions/${a}/messages`, {
    method: 'POST',
    body: { clientMessageId: randomUUID(), expectedRevision: 1, body: 'From another tab' },
    h,
  });
  await page.reload();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('My considered reply');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByText(/New messages arrived while you were writing/)).toBeVisible();
  await expect(page.getByText('From another tab').last()).toBeVisible();
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('My considered reply');
  await page.getByRole('button', { name: 'Send after reading' }).click();
  // Exact: the stale notice ("…was not sent. Read them…") contains the same letters.
  await expect(page.getByText('Sent.', { exact: true })).toBeVisible();
  const messages = await call(`/v1/cowork-sessions/${a}/messages`, { h });
  expect(messages.items.map((m: { body: string }) => m.body)).toEqual([
    'Commerce first note',
    'From another tab',
    'My considered reply',
  ]);

  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations).toEqual([]);
});
