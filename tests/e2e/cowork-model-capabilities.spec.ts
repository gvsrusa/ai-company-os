import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { OIDC } from '../support/env.js';
import { apiOrigin as API, atApp } from './origins.js';

/**
 * Cowork 08 — qualify model routes by named model and operation (ADR-0225). Real Keycloak, real
 * API, real PostgreSQL. The endpoint is a controlled OpenAI-compatible responder on this machine
 * (loopback endpoints are allowed in development) that records every request; it qualifies no
 * real provider. Named external models stay NOT YET QUALIFIED until actually run.
 *
 * Covers: the four separate facts before any check, the qualify dialog naming destination and
 * maximum charge before sending, exactly one request per qualification, the recorded result and
 * evidence, a declaration making the earlier qualification no longer count, axe and reflow.
 */
const run = Date.now().toString(36);
let responder: Server;
let base = '';
const seen: { path: string; body: Record<string, unknown> }[] = [];

test.beforeAll(async () => {
  responder = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
      seen.push({ path: req.url ?? '', body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `chatcmpl-${randomUUID()}`,
          choices: [{ message: { role: 'assistant', content: 'ready' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 40, completion_tokens: 3 },
        }),
      );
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

test('qualify a named model route, then see a declaration retire it', async ({ page }) => {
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
  tenant = (await call('POST', '/v1/tenants', { slug: `caps-${run}`, name: `Caps ${run}` })).id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;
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
  await call('POST', `/v1/companies/${company}/agents`, {
    slug: 'ada',
    name: 'Ada',
    roleTitle: 'Analyst',
    instructions: 'Answer briefly.',
    allowedTools: [],
    modelRoutes: [ROUTE],
  });

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/t/${tenant}/c/${company}/agents/models`);
  await page.getByRole('link', { name: ROUTE }).first().click();

  // Before any check: configured, reachability unknown, nothing qualified or eligible.
  const facts = page.getByRole('group', { name: 'Capability facts' });
  await expect(facts).toContainText('Unknown: no current check sent a request');
  await expect(page.getByText('Not yet qualified').first()).toBeVisible();
  expect(seen).toHaveLength(0);

  // The dialog names destination and charge before anything is sent; then exactly one request.
  await page.getByRole('button', { name: 'Qualify text answer…' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText(base);
  await expect(dialog).toContainText('None (free or local)');
  expect(seen).toHaveLength(0);
  await dialog.getByRole('button', { name: 'Send one request' }).click();
  await expect(page.getByText(/Recorded\. Qualified/)).toBeVisible();
  expect(seen).toHaveLength(1);
  expect(seen[0]!.path).toBe('/v1/chat/completions');
  expect(seen[0]!.body.model).toBe('gpt-e2e');
  expect('store' in seen[0]!.body).toBe(false);
  await page.reload();
  await expect(facts).toContainText('Text answer');
  await expect(page.getByText('Evidence').first()).toBeVisible();
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  // A new declaration revision: the earlier qualification no longer counts.
  await page.getByRole('button', { name: 'Declare capabilities…' }).click();
  await page.getByRole('button', { name: 'Save declaration' }).click();
  await expect(page.getByText(/Declared revision 1/)).toBeVisible();
  await page.reload();
  await expect(page.getByText('No longer current').first()).toBeVisible();
  expect(seen).toHaveLength(1);

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  }
});
