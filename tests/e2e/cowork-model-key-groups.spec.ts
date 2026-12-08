import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { OIDC } from '../support/env.js';
import { apiOrigin as API, atApp } from './origins.js';

/**
 * Cowork 08b — discover named models and rotate a bounded provider key group (ADR-0225
 * addendum). Real Keycloak, real API, real PostgreSQL and vault. The endpoint is a controlled
 * OpenAI-compatible responder on this machine that records every request; key `KEY_GOOD` is
 * entitled to `gpt-e2e`, `KEY_BAD` is refused. It qualifies no real provider.
 *
 * Covers: references-only editing, discovery listing actual model IDs, the check dialog naming
 * destination, storage, location, concurrency and total before sending, a rotating call that
 * advances past a refused key and identifies the selected reference, no secret value in the page,
 * axe and reflow at 375/768/1440.
 */
const run = Date.now().toString(36);
const GOOD = `kg-${randomUUID()}`;
const BAD = `kb-${randomUUID()}`;
let responder: Server;
let base = '';
const seen: { method: string; path: string; auth: string }[] = [];

test.beforeAll(async () => {
  responder = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const auth = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      seen.push({ method: req.method ?? '', path: req.url ?? '', auth });
      const json = (code: number, b: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(b));
      };
      if (auth !== GOOD) return json(401, { error: { message: 'invalid key' } });
      if (req.method === 'GET') return json(200, { data: [{ id: 'gpt-e2e' }] });
      return json(200, {
        id: `chatcmpl-${randomUUID()}`,
        choices: [{ message: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 40, completion_tokens: 3 },
      });
    });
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

test('manage a key group, discover models and make one rotating call', async ({ page }) => {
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
  tenant = (await call('POST', '/v1/tenants', { slug: `keys-${run}`, name: `Keys ${run}` })).id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;
  await call('PUT', `/v1/companies/${company}/secrets/KEY_GOOD`, { value: GOOD });
  await call('PUT', `/v1/companies/${company}/secrets/KEY_BAD`, { value: BAD });
  const ROUTE = 'openai-compatible:lab:gpt-e2e';
  await call(
    'POST',
    `/v1/companies/${company}/model-endpoints`,
    {
      alias: 'lab',
      baseUrl: `${base}/v1`,
      pricePer1kPromptMicros: 0,
      pricePer1kCompletionMicros: 0,
    },
    { 'Idempotency-Key': randomUUID() },
  );
  await call(
    'PUT',
    `/v1/companies/${company}/execution-policy`,
    {
      allowedTools: [],
      allowedModelRoutes: [ROUTE],
      maxSteps: 3,
      maxToolCalls: 2,
      maxTotalTokens: 50_000,
      maxDurationSeconds: 120,
    },
    { 'If-Match': '"0"' },
  );

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/t/${tenant}/c/${company}/agents/models`);
  await expect(page.getByText('No key group: calls use no credential.')).toBeVisible();

  // References only, in order: the refused key first.
  await page.getByRole('button', { name: 'Add a key group…' }).click();
  await page.getByLabel('References in order').fill('vault:KEY_BAD\nvault:KEY_GOOD');
  await page.getByRole('button', { name: 'Save references' }).click();
  await expect(page.getByText(/Saved revision 1 with 2 references/)).toBeVisible();
  await page.reload();
  await expect(page.getByText('Never checked.').first()).toBeVisible();
  expect(seen).toHaveLength(0);

  // Discovery lists actual model IDs with the chosen reference; no charge.
  await page.getByRole('button', { name: 'Discover models…' }).click();
  const discover = page.getByRole('dialog');
  await expect(discover).toContainText(base);
  await discover.getByLabel('Reference').selectOption('2');
  await discover.getByRole('button', { name: 'Send one listing request' }).click();
  await expect(page.getByText(/Recorded\./)).toBeVisible();
  expect(seen.filter((s) => s.method === 'GET')).toHaveLength(1);
  await page.reload();
  await page.getByText(/Named models/).click();
  await expect(page.getByText(/Discovered; not declared; not yet qualified/)).toBeVisible();

  // A rotating call: terms before sending, the refused key advances, the good key answers.
  await page.getByRole('button', { name: 'One rotating call…' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText(base);
  await expect(dialog).toContainText('Platform worker');
  await expect(dialog).toContainText('Not stored by the provider');
  await expect(dialog).toContainText('At most 2 checks in flight');
  await expect(dialog.getByLabel(/Named model/)).toContainText('gpt-e2e: no charge');
  const before = seen.length;
  await dialog.getByRole('button', { name: 'Send' }).click();
  await expect(
    page.getByText(/#1 vault:KEY_BAD: Invalid credential; #2 vault:KEY_GOOD: Answered/),
  ).toBeVisible();
  // Axe below must see the page, not the dialog's closing overlay fading over it.
  await expect(dialog).toBeHidden();
  expect(seen.slice(before).map((s) => s.auth)).toEqual([BAD, GOOD]);

  // No secret value is ever rendered.
  const html = await page.content();
  expect(html.includes(GOOD) || html.includes(BAD)).toBe(false);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  }
});
