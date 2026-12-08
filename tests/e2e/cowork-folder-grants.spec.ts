import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { OIDC } from '../support/env.js';
import { apiOrigin as API, atApp, serverEnv } from './origins.js';

/**
 * Cowork 09 (ADR-0219): an owner grants a private worker's folder to a project on Worker pools ›
 * Folders; a member lists it from a task, previews one file and pins that revision; an auditor
 * sees the pin read-only. Real Keycloak, real API, the real private worker binary on a temp dir.
 */
const run = Date.now().toString(36);
const handle = randomUUID();
const readme = '# Customer notes\n\nRenewal is due in March.\n';
let tenant = '';
let company = '';
let project = '';
let task = '';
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

async function call<T = { id: string }>(tok: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(`${API}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${tok}`,
      'content-type': 'application/json',
      ...(tenant ? { 'x-tenant-id': tenant } : {}),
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
  tenant = (await call(alice, '/v1/tenants', { slug: `folders-${run}`, name: `Folders ${run}` }))
    .id;
  company = (await call(alice, `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' }))
    .id;
  project = (
    await call(alice, `/v1/companies/${company}/projects`, { slug: 'notes', name: 'Notes' })
  ).id;
  task = (
    await call(alice, `/v1/projects/${project}/tasks`, {
      title: 'Summarize the customer notes',
      description: 'Use the pinned notes.',
      acceptanceCriteria: ['Summary written'],
    })
  ).id;
  for (const [user, role] of [
    ['dave@alpha.test', 'member'],
    ['carol@alpha.test', 'auditor'],
  ] as const) {
    const inv = await call<{ code: string }>(alice, `/v1/tenants/${tenant}/invitations`, { role });
    await call(await token(user), '/v1/invitations/redeem', { code: inv.code });
  }
  const pool = await call<{ token: string }>(alice, `/v1/companies/${company}/worker-pools`, {
    name: 'Laptop',
  });
  dir = await mkdtemp(join(tmpdir(), 'aicos-e2e-folders-'));
  await mkdir(join(dir, 'root', 'docs'), { recursive: true });
  await writeFile(join(dir, 'root', 'docs', 'readme.md'), readme);
  await writeFile(
    join(dir, 'roots.json'),
    JSON.stringify([{ handle, label: 'Customer docs', path: join(dir, 'root'), generation: 1 }]),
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
        POOL_CONCURRENCY: '1',
        HEARTBEAT_INTERVAL_SECONDS: '5',
        WORKER_HEALTH_PORT: String(20000 + Math.floor(Math.random() * 20000)),
      },
      stdio: 'ignore',
    },
  );
  await expect
    .poll(
      async () =>
        (
          await call<{ items: { rootHandle: string }[] }>(
            alice,
            `/v1/companies/${company}/folder-roots`,
          )
        ).items.length,
      { timeout: 30_000 },
    )
    .toBe(1);
});

test.afterAll(async () => {
  worker?.kill('SIGTERM');
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('owner grants, member previews and pins, auditor reads', async ({ browser }) => {
  test.setTimeout(180_000);
  for (const width of [1440, 768, 375]) {
    const ctx = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await ctx.newPage();
    await signIn(page, 'alice@alpha.test');
    await page.goto(`/t/${tenant}/c/${company}/worker-pools`);
    const folders = page.getByRole('region', { name: 'Folders' });
    await expect(folders.getByText('Customer docs', { exact: true })).toBeVisible();
    await expect(folders).toContainText(handle);
    await expect(folders).not.toContainText(dir);
    expect((await new AxeBuilder({ page }).include('#folders-h').analyze()).violations).toEqual([]);
    if (width === 1440) {
      await folders.getByLabel('Project for Customer docs').selectOption({ label: 'Notes' });
      await folders.getByRole('button', { name: 'Grant read' }).press('Enter');
      await expect(folders.getByRole('button', { name: 'Revoke Notes' })).toBeVisible();
    }
    await ctx.close();
  }

  const member = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await member.newPage();
  await signIn(page, 'dave@alpha.test');
  await page.goto(`/t/${tenant}/c/${company}/worker-pools`);
  await expect(page.getByRole('region', { name: 'Folders' })).toContainText('Read-only');
  await page.goto(`/t/${tenant}/task/${task}`);
  const source = page.getByRole('region', { name: 'Private folder sources' });
  await expect(source).toContainText('No folder revision is pinned yet.');
  await source.getByRole('button', { name: 'List folder' }).click();
  await source.getByRole('button', { name: 'Open docs' }).click();
  await source.getByRole('button', { name: 'Preview readme.md' }).click();
  await expect(source.getByLabel('Preview of docs/readme.md')).toContainText('Renewal is due');
  await source.getByRole('button', { name: 'Pin this revision' }).click();
  await expect(
    source.getByRole('status').filter({ hasText: 'Pinned docs/readme.md' }),
  ).toBeVisible();
  await page.reload();
  await expect(source).toContainText('docs/readme.md');
  expect((await new AxeBuilder({ page }).include('#folder-source-h').analyze()).violations).toEqual(
    [],
  );
  await member.close();

  const auditor = await browser.newContext({ viewport: { width: 375, height: 900 } });
  const ap = await auditor.newPage();
  await signIn(ap, 'carol@alpha.test');
  await ap.goto(`/t/${tenant}/task/${task}`);
  const read = ap.getByRole('region', { name: 'Private folder sources' });
  await expect(read).toContainText('docs/readme.md');
  await expect(read).toContainText('Read-only');
  await expect(read.getByRole('button', { name: 'List folder' })).toHaveCount(0);
  await auditor.close();
});
