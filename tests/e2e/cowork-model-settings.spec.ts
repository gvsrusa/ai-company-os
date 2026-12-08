import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { OIDC } from '../support/env.js';
import { apiOrigin as API, atApp } from './origins.js';

/**
 * Cowork 07a — Models and providers. Real Keycloak sign-in, real API, real PostgreSQL. The
 * endpoint below is a controlled metadata responder on this machine (loopback endpoints are
 * allowed in development): it answers a model list for its test key only and records every
 * request. It qualifies no real provider. Private Ollama and the organization-owned OpenAI test
 * model remain NOT YET QUALIFIED until their actual installation or account is checked.
 *
 * Covers: a reference-only endpoint save (the key never appears in the page), verification,
 * keyboard route reorder, the disable impact review and recovery of a stale route-order edit.
 */
const run = Date.now().toString(36);
const KEY = `sk-e2e-PLAINTEXT-${run}`;
let responder: Server;
let base = '';
const seen: string[] = [];

test.beforeAll(async () => {
  responder = createServer((req, res) => {
    seen.push(req.url ?? '');
    const ok = req.headers.authorization === `Bearer ${KEY}`;
    res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify(ok ? { object: 'list', data: [{ id: 'gpt-e2e' }] } : { error: 'no' }));
  });
  await new Promise<void>((r) => responder.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(responder.address() as AddressInfo).port}`;
});
test.afterAll(async () => {
  await new Promise((r) => responder?.close(r));
});

async function token() {
  const res = await fetch(OIDC.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: OIDC.testClientId,
      username: 'alice@alpha.test',
      password: OIDC.password,
      scope: 'openid',
    }),
  });
  expect(res.ok).toBe(true);
  return ((await res.json()) as { access_token: string }).access_token;
}

test('configure, verify, reorder and disable a model route', async ({ page }) => {
  const bearer = await token();
  let tenant = '';
  const call = async <T = { id: string; version: number }>(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<T> => {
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
    const json = (await res.json().catch(() => null)) as T;
    expect(res.ok, `${method} ${path}: ${res.status} ${JSON.stringify(json)}`).toBe(true);
    return json;
  };
  tenant = (await call('POST', '/v1/tenants', { slug: `models-${run}`, name: `Models ${run}` })).id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;
  const ROUTE = 'openai-compatible:lab:gpt-e2e';
  await call('PUT', `/v1/companies/${company}/secrets/LAB_KEY`, { value: KEY });
  await call(
    'PUT',
    `/v1/companies/${company}/execution-policy`,
    {
      allowedTools: [],
      allowedModelRoutes: ['ollama:qwen3:4b', ROUTE],
      maxSteps: 3,
      maxToolCalls: 2,
      maxTotalTokens: 50_000,
      maxDurationSeconds: 120,
    },
    { 'If-Match': '"0"' },
  );
  const ada = await call('POST', `/v1/companies/${company}/agents`, {
    slug: 'ada',
    name: 'Ada',
    roleTitle: 'Analyst',
    instructions: 'Answer briefly.',
    allowedTools: [],
    modelRoutes: [ROUTE, 'ollama:qwen3:4b'],
  });

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);
  await page.setViewportSize({ width: 1440, height: 900 });
  const here = `/t/${tenant}/c/${company}/agents/models`;

  // Reference-only save: the sheet takes vault:LAB_KEY, never the key.
  await page.goto(here);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Models and providers');
  await page.getByRole('button', { name: 'Add endpoint' }).click();
  await page.getByLabel('Alias').fill('lab');
  await page.getByLabel('Base URL').fill(`${base}/v1`);
  await page.getByLabel('API key reference').fill('vault:LAB_KEY');
  await page.getByRole('button', { name: 'Add endpoint' }).last().click();
  await expect(page.getByText('Added endpoint lab')).toBeVisible();
  await page.reload();
  expect(await page.content()).not.toContain(KEY);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  // Open the route: allowed, its price, credential reference, not verified yet.
  await page.getByRole('link', { name: ROUTE }).first().click();
  await expect(page.locator('#route')).toBeFocused();
  const facts = page.getByRole('group', { name: 'Route facts' });
  await expect(facts).toContainText('Allowed by policy version 1');
  await expect(facts).toContainText('vault:LAB_KEY');
  await expect(facts).toContainText('Zero (configured on the endpoint)');
  await expect(facts).toContainText('Not verified for the current configuration');

  // Verify: one metadata read with the vaulted key; the page reports only what it observed.
  seen.length = 0;
  await page.getByRole('button', { name: 'Verify for Ada' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Observed' })).toBeVisible();
  expect(seen).toEqual(['/v1/models']);
  await page.reload();
  await expect(facts).toContainText('Ada: Observed');
  expect(await page.content()).not.toContain(KEY);

  // Keyboard reorder: move the local route up, save.
  const up = page.getByRole('button', { name: 'Move ollama:qwen3:4b up' });
  await up.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('ollama:qwen3:4b would become the preferred route.')).toBeVisible();
  await page.getByRole('button', { name: 'Save route order' }).click();
  await expect(page.getByText(/Saved Ada’s route order \(version 2\)/)).toBeVisible();

  // A stale edit: change Ada elsewhere, then save a draft from the old version.
  await page.getByRole('button', { name: `Move ${ROUTE} up` }).click();
  await call('PATCH', `/v1/agents/${ada.id}`, { roleTitle: 'Lead analyst' }, { 'If-Match': '"2"' });
  await page.getByRole('button', { name: 'Save route order' }).click();
  await expect(
    page.getByRole('alert').filter({ hasText: 'Your unsaved order is kept' }),
  ).toBeVisible();
  await page.getByRole('button', { name: /Keep my order on version 3/ }).click();
  await page.getByRole('button', { name: 'Save route order' }).click();
  await expect(page.getByText(/Saved Ada’s route order \(version 4\)/)).toBeVisible();

  // Disable: review the impact first, then a version-checked policy change.
  await page.getByRole('button', { name: 'Disable…' }).click();
  const dialog = page.getByRole('dialog');
  // The kept order made this route Ada's preferred one again; ordered routing needs the preferred
  // route allowed (ADR-0034), so the review warns that disabling it strands Ada.
  await expect(dialog).toContainText(
    'Ada: has no other allowed route it can reach, so it will not be able to run.',
  );
  await dialog.getByRole('button', { name: 'Disable route' }).click();
  await expect(
    page.getByText(/Disabled openai-compatible:lab:gpt-e2e \(policy version 2\)/),
  ).toBeVisible();
  await page.reload();
  await expect(page.getByRole('group', { name: 'Route facts' })).toContainText(
    'Not allowed by policy version 2',
  );

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  }
});
