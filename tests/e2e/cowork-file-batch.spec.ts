import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { OIDC } from '../support/env.js';
import { apiOrigin as API, atApp, serverEnv } from './origins.js';

/**
 * Cowork 10 (ADR-0226): an owner opts a dedicated private worker in and lets a project stage
 * and publish; a member proposes a batch, reviews the staged manifest, types the overwritten
 * file's name and publishes only the reviewed changes; an auditor reads the receipts. Real
 * Keycloak, real API, the real private worker binary on a temp dir.
 */
const run = Date.now().toString(36);
const handle = randomUUID();
let tenant = '';
let company = '';
let project = '';
let dir = '';
let worker: ChildProcess | undefined;

async function token(user: string) {
  const r = await fetch(OIDC.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: OIDC.testClientId,
      username: user,
      password: OIDC.password,
      scope: 'openid',
    }),
  });
  return ((await r.json()) as { access_token: string }).access_token;
}

async function call<T = { id: string }>(
  tok: string,
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
  headers: Record<string, string> = {},
): Promise<T> {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${tok}`,
      'content-type': 'application/json',
      ...(tenant ? { 'x-tenant-id': tenant } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await r.json()) as T;
  if (r.status >= 300) throw new Error(`${path} → ${r.status} ${JSON.stringify(json)}`);
  return json;
}

async function signIn(page: Page, user: string) {
  await page.goto('/');
  await page.fill('#username', user);
  await page.fill('#password', OIDC.password);
  await page.click('#kc-login');
  await expect(page).toHaveURL(atApp);
}

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const alice = await token('alice@alpha.test');
  tenant = (await call(alice, '/v1/tenants', { slug: `batches-${run}`, name: `Batches ${run}` }))
    .id;
  company = (await call(alice, `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' }))
    .id;
  project = (
    await call(alice, `/v1/companies/${company}/projects`, { slug: 'notes', name: 'Notes' })
  ).id;
  for (const [user, role] of [
    ['dave@alpha.test', 'member'],
    ['carol@alpha.test', 'auditor'],
  ] as const) {
    const inv = await call<{ code: string }>(alice, `/v1/tenants/${tenant}/invitations`, { role });
    await call(await token(user), '/v1/invitations/redeem', { code: inv.code });
  }
  const pool = await call<{ token: string }>(alice, `/v1/companies/${company}/worker-pools`, {
    name: 'Workstation',
  });
  dir = await mkdtemp(join(tmpdir(), 'aicos-e2e-batches-'));
  await mkdir(join(dir, 'root', 'docs'), { recursive: true });
  await writeFile(join(dir, 'root', 'docs', 'draft.md'), 'final text\n');
  await writeFile(join(dir, 'root', 'docs', 'report.md'), 'old report\n');
  await writeFile(
    join(dir, 'roots.json'),
    JSON.stringify([
      { handle, label: 'Customer docs', path: join(dir, 'root'), generation: 1, write: true },
    ]),
  );
  worker = spawn(
    // The binary `pnpm build` installs (as tests/e2e/private-worker.ts uses), not a stale debug one.
    serverEnv.AICOS_PRIVATE_WORKER_BIN ?? resolve('apps/worker/dist/aicos-private-worker'),
    [],
    {
      env: {
        PATH: serverEnv.PATH ?? process.env.PATH,
        HOME: serverEnv.HOME ?? process.env.HOME,
        TMPDIR: dir,
        NODE_ENV: 'test',
        AICOS_API_URL: API,
        PRIVATE_POOL_TOKEN: pool.token,
        PRIVATE_POOL_STATE_DIR: join(dir, 'state'),
        PRIVATE_POOL_FOLDER_ROOTS: join(dir, 'roots.json'),
        PRIVATE_POOL_FOLDER_WRITE: 'dedicated',
        POOL_CONCURRENCY: '1',
        HEARTBEAT_INTERVAL_SECONDS: '5',
        WORKER_HEALTH_PORT: String(20000 + Math.floor(Math.random() * 20000)),
      },
      stdio: 'ignore',
    },
  );
  const roots = async () =>
    (
      await call<{ items: { rootHandle: string; installation: { id: string } }[] }>(
        alice,
        `/v1/companies/${company}/folder-roots`,
      )
    ).items;
  await expect.poll(async () => (await roots()).length, { timeout: 30_000 }).toBe(1);
  const installation = (await roots())[0]!.installation.id;
  const grants = `/v1/projects/${project}/folder-grants/${handle}`;
  await call(alice, grants, { access: 'read' }, 'PUT', { 'if-match': '"0"' });
  await call(
    alice,
    `/v1/companies/${company}/folder-write/installations/${installation}`,
    { dedicated: true },
    'PUT',
    { 'if-match': '"0"' },
  );
  for (const cap of ['stage', 'publish'])
    await call(alice, `${grants}/write/${cap}`, { installationId: installation }, 'PUT', {
      'if-match': '"0"',
    });
});

test.afterAll(async () => {
  worker?.kill('SIGTERM');
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('member stages, reviews and publishes; auditor reads receipts', async ({ browser }) => {
  test.setTimeout(180_000);
  const owner = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const op = await owner.newPage();
  await signIn(op, 'alice@alpha.test');
  await op.goto(`/t/${tenant}/c/${company}/worker-pools`);
  const write = op.getByRole('region', { name: 'Folder write-back' });
  await expect(write.getByRole('button', { name: 'Stop write-back' })).toBeVisible();
  await expect(write).toContainText('publish');
  expect(
    (await new AxeBuilder({ page: op }).include('#folder-write-h').analyze()).violations,
  ).toEqual([]);
  await owner.close();

  const member = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await member.newPage();
  await signIn(page, 'dave@alpha.test');
  await page.goto(`/t/${tenant}/c/${company}/worker-pools/folders/batches`);
  await expect(page.getByRole('region', { name: 'Batches' })).toContainText('No file batch yet.');
  const propose = page.getByRole('region', { name: 'Propose a batch' });
  await propose.getByLabel('Title').fill('Promote the draft');
  await propose.getByLabel('Changes, one per line').fill('move docs/draft.md -> docs/report.md');
  await propose.getByRole('button', { name: 'Stage batch' }).click();
  await expect(page).toHaveURL(/folders\/batches\/[0-9a-f-]{36}$/);
  // Staging changes nothing on disk.
  expect(await readFile(join(dir, 'root', 'docs', 'report.md'), 'utf8')).toBe('old report\n');
  await expect
    .poll(
      async () => {
        await page.reload();
        return page.getByRole('region', { name: 'Manifest' }).innerText();
      },
      { timeout: 30_000 },
    )
    .toContain('Overwrites a file');
  const publish = page.getByRole('region', { name: 'Publish reviewed changes' });
  await publish.getByLabel(/1\. Move docs\/draft\.md/).check();
  await publish.getByRole('button', { name: 'Publish reviewed changes' }).click();
  await expect(publish.getByRole('alert')).toContainText('exact file name');
  await publish.getByLabel(/Type report\.md to overwrite/).fill('report.md');
  await publish.getByRole('button', { name: 'Publish reviewed changes' }).click();
  await expect
    .poll(
      async () => {
        await page.reload();
        return page.getByRole('region', { name: 'Attempts and receipts' }).innerText();
      },
      { timeout: 30_000 },
    )
    .toContain('Applied');
  expect(await readFile(join(dir, 'root', 'docs', 'report.md'), 'utf8')).toBe('final text\n');
  for (const width of [768, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByRole('region', { name: 'Manifest' })).toBeVisible();
  }
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  const url = page.url();
  await member.close();

  const auditor = await browser.newContext({ viewport: { width: 375, height: 900 } });
  const ap = await auditor.newPage();
  await signIn(ap, 'carol@alpha.test');
  await ap.goto(url);
  await expect(ap.getByRole('region', { name: 'Attempts and receipts' })).toContainText('Applied');
  await expect(ap.getByRole('region', { name: 'Publish reviewed changes' })).toHaveCount(0);
  await expect(ap.getByRole('button', { name: 'Discard batch' })).toHaveCount(0);
  await auditor.close();
});
