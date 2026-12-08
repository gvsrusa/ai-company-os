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
 * Cowork 09b (ADR-0219 addendum): a member opens a project's folders from two roots of one
 * installation, searches a listed name, sends a file that the installation pins, saves it into a
 * folder through a reviewed batch, and stages a copy between the roots; an auditor only looks.
 * Real Keycloak, real API, the real private worker binary on a temp dir.
 */
const run = Date.now().toString(36);
const docs = randomUUID();
const refs = randomUUID();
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
  tenant = (await call(alice, '/v1/tenants', { slug: `intake-${run}`, name: `Intake ${run}` })).id;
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
  dir = await mkdtemp(join(tmpdir(), 'aicos-e2e-intake-'));
  await mkdir(join(dir, 'docs'), { recursive: true });
  await mkdir(join(dir, 'refs'));
  await writeFile(join(dir, 'refs', 'glossary.md'), 'glossary\n');
  await writeFile(join(dir, 'upload.txt'), 'sent from the browser\n');
  await writeFile(
    join(dir, 'roots.json'),
    JSON.stringify([
      { handle: docs, label: 'Customer docs', path: join(dir, 'docs'), generation: 1, write: true },
      { handle: refs, label: 'Reference', path: join(dir, 'refs'), generation: 1, write: false },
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
  await expect.poll(async () => (await roots()).length, { timeout: 30_000 }).toBe(2);
  const installation = (await roots())[0]!.installation.id;
  for (const h of [docs, refs])
    await call(alice, `/v1/projects/${project}/folder-grants/${h}`, { access: 'read' }, 'PUT', {
      'if-match': '"0"',
    });
  await call(
    alice,
    `/v1/companies/${company}/folder-write/installations/${installation}`,
    { dedicated: true },
    'PUT',
    { 'if-match': '"0"' },
  );
  for (const cap of ['stage', 'publish'])
    await call(
      alice,
      `/v1/projects/${project}/folder-grants/${docs}/write/${cap}`,
      { installationId: installation },
      'PUT',
      { 'if-match': '"0"' },
    );
  const dave = await token('dave@alpha.test');
  const read = await call(dave, `/v1/projects/${project}/folder-grants/${refs}/reads`, {
    kind: 'manifest',
  });
  await expect
    .poll(
      async () =>
        (await call<{ disposition: string }>(dave, `/v1/folder-reads/${read.id}`)).disposition,
      {
        timeout: 30_000,
      },
    )
    .not.toBe('pending');
});

test.afterAll(async () => {
  worker?.kill('SIGTERM');
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('member explores two roots, sends and saves a file, stages a copy', async ({ browser }) => {
  test.setTimeout(180_000);
  const member = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await member.newPage();
  await signIn(page, 'dave@alpha.test');
  const explore = `/t/${tenant}/c/${company}/worker-pools/folders/explore/${project}`;
  await expect
    .poll(
      async () => {
        await page.goto(explore);
        return page.getByRole('region', { name: 'Folders' }).innerText();
      },
      { timeout: 30_000 },
    )
    .toContain('Receiving files');
  await expect(page.getByRole('region', { name: 'Folders' })).toContainText('Reference');

  await page.getByLabel('Name contains').fill('gloss');
  await page.getByLabel('Name contains').press('Enter');
  await expect(page.getByRole('region', { name: 'Find by name' })).toContainText('glossary.md');

  const send = page.getByRole('region', { name: 'Send files' });
  await send.getByLabel('Folder', { exact: true }).selectOption({ label: 'Customer docs' });
  await send.getByLabel('Save them into the folder after review').check();
  await send.getByLabel('Destination folder inside it').fill('inbox');
  await send.getByLabel('Files').setInputFiles(join(dir, 'upload.txt'));
  await send.getByRole('button', { name: 'Send files' }).click();
  await send.getByRole('link', { name: 'Open the sent files' }).click();
  // The link is a client navigation: reloading before it lands would reload this page.
  await expect(page).toHaveURL(/folders\/intakes\/[0-9a-f-]{36}$/);
  await expect
    .poll(
      async () => {
        await page.reload();
        return page.getByRole('region', { name: /^Files\b/ }).innerText();
      },
      { timeout: 30_000 },
    )
    .toContain('Pinned on the installation');
  const save = page.getByRole('region', { name: 'Save to the project folder' });
  await save.getByLabel('Title').fill('File the upload');
  await save.getByRole('button', { name: 'Stage save' }).click();
  await expect(page).toHaveURL(/folders\/batches\/[0-9a-f-]{36}$/);
  await expect
    .poll(
      async () => {
        await page.reload();
        return page.getByRole('region', { name: 'Manifest' }).innerText();
      },
      { timeout: 30_000 },
    )
    .toContain('Save sent file');
  await expect(readFile(join(dir, 'docs', 'inbox', 'upload.txt'), 'utf8')).rejects.toThrow();

  await page.goto(explore);
  const copy = page.getByRole('region', { name: 'Copy a file' });
  await copy.getByLabel('Title').fill('Bring the glossary');
  await copy.getByLabel('From folder').selectOption({ label: 'Reference' });
  await copy.getByLabel('From path').fill('glossary.md');
  await copy.getByLabel('To path').fill('glossary.md');
  await copy.getByRole('button', { name: 'Stage copy' }).click();
  await expect(page).toHaveURL(/folders\/batches\/[0-9a-f-]{36}$/);

  await page.goto(explore);
  for (const width of [768, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByRole('region', { name: 'Folders' })).toBeVisible();
  }
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await member.close();

  const auditor = await browser.newContext({ viewport: { width: 375, height: 900 } });
  const ap = await auditor.newPage();
  await signIn(ap, 'carol@alpha.test');
  await ap.goto(explore);
  await expect(ap.getByRole('region', { name: 'Folders' })).toContainText('Customer docs');
  await expect(ap.getByRole('region', { name: 'Send files' })).toHaveCount(0);
  await expect(ap.getByRole('region', { name: 'Copy a file' })).toHaveCount(0);
  await auditor.close();
});
