import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { tokenFor } from '../support/api.js';
import { OIDC } from '../support/env.js';
import { apiOrigin, atApp } from './origins.js';

/**
 * Cowork 06c browser journey (ADR-0223): from a session, an owner selects two messages, redacts a
 * secret by selecting it with the keyboard, previews the seeded file, starts a private draft,
 * edits the instructions, sees installed-versus-proposed changes, submits for review, and then
 * approves the version as the separate action. The secret never appears in the draft.
 */
const run = Date.now().toString(36);
const SECRET = `tok-${run}-secret`;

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

test('an owner drafts a skill from selected, redacted messages and submits it for review', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const tenant = (
    await call('/v1/tenants', {
      method: 'POST',
      body: { name: `Skill chat ${run}`, slug: `skill-chat-${run}` },
    })
  ).id as string;
  const h = { 'X-Tenant-Id': tenant };
  const company = (
    await call(`/v1/tenants/${tenant}/companies`, {
      method: 'POST',
      body: { slug: 'acme', name: 'Acme' },
      h,
    })
  ).id as string;
  const project = (
    await call(`/v1/companies/${company}/projects`, {
      method: 'POST',
      body: { slug: 'ops', name: 'Ops' },
      h,
    })
  ).id as string;
  const session = (
    await call(`/v1/projects/${project}/cowork-sessions`, {
      method: 'POST',
      body: { title: 'Incident review', clientSessionId: randomUUID() },
      h,
    })
  ).session.id as string;
  const steps = `Read the logs with ${SECRET} then page on-call.`;
  for (const [i, body] of [steps, 'Always label severity first.'].entries())
    await call(`/v1/cowork-sessions/${session}/messages`, {
      method: 'POST',
      body: { clientMessageId: randomUUID(), expectedRevision: i, body },
      h,
    });

  await signIn(page);
  await page.goto(`/t/${tenant}/c/${company}/cowork/sessions/${session}`);
  await page.getByRole('link', { name: 'Draft a skill from these messages' }).click();
  await expect(
    page.getByRole('heading', { level: 1, name: 'Draft a skill from this conversation' }),
  ).toBeVisible();
  await page.getByLabel('Skill key').fill('incident-notes');
  await page.getByRole('checkbox', { name: /Message #1/ }).check();
  await page.getByRole('checkbox', { name: /Message #2/ }).check();
  // Select the secret in the read-only text and redact it.
  const area = page.getByLabel(/Select a passage/).first();
  const start = steps.indexOf(SECRET);
  await area.evaluate(
    (el, [s, e]) => (el as HTMLTextAreaElement).setSelectionRange(s!, e!),
    [start, start + SECRET.length],
  );
  await page.getByRole('button', { name: 'Redact selection' }).first().click();
  await expect(page.getByText('Characters', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Preview the draft' }).click();
  const preview = page.getByRole('region', { name: 'Draft preview' });
  await expect(preview).toBeVisible();
  await expect(preview).not.toContainText(SECRET);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await page.getByRole('button', { name: 'Start private draft' }).click();

  await expect(page).toHaveURL(/\/agents\/skills\/chat-drafts\//);
  await expect(page.getByRole('heading', { level: 1, name: 'incident-notes' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Extracted passages' })).toContainText(
    '[redacted]',
  );
  await expect(page.locator('main')).not.toContainText(SECRET);
  await page.getByLabel('Edit SKILL.md').fill('Label severity first, then page on-call.');
  await page.getByRole('button', { name: 'Save file' }).click();
  await expect(page.getByText('Saved privately')).toBeVisible();
  await expect(page.getByRole('region', { name: /Changes to SKILL.md/ })).toBeVisible();
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  await page.getByRole('button', { name: 'Submit for review' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Submit for review' }).click();
  await expect(page.getByText('waiting for approval')).toBeVisible();
  await page.getByRole('button', { name: 'Approve this version' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText(/Status: approved/)).toBeVisible();
});
