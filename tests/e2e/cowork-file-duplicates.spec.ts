import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { OIDC } from '../support/env.js';
import { apiOrigin as API, atApp, serverEnv } from './origins.js';

/**
 * Cowork 10b (ADR-0226 addendum): a member scans two granted folders for identical files, keeps
 * one copy, reviews and types the name of the copy to remove, stages a guarded batch and
 * publishes it; the kept copy is untouched. An auditor sees the groups but cannot remove. Real
 * Keycloak, real API, the real private worker binary on a temp dir.
 */
const run = Date.now().toString(36);
const docs = randomUUID();
const copies = randomUUID();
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
  tenant = (await call(alice, '/v1/tenants', { slug: `dups-${run}`, name: `Duplicates ${run}` }))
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
  dir = await mkdtemp(join(tmpdir(), 'aicos-e2e-dups-'));
  await mkdir(join(dir, 'docs'), { recursive: true });
  await mkdir(join(dir, 'copies', 'old'), { recursive: true });
  await writeFile(join(dir, 'docs', 'plan.md'), 'the plan\n');
  await writeFile(join(dir, 'copies', 'old', 'plan (1).md'), 'the plan\n');
  await writeFile(join(dir, 'copies', 'other.md'), 'other text\n');
  await writeFile(
    join(dir, 'roots.json'),
    JSON.stringify([
      { handle: docs, label: 'Docs', path: join(dir, 'docs'), generation: 1, write: true },
      { handle: copies, label: 'Copies', path: join(dir, 'copies'), generation: 1, write: true },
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
  const grant = (h: string) => `/v1/projects/${project}/folder-grants/${h}`;
  for (const h of [docs, copies])
    await call(alice, grant(h), { access: 'read' }, 'PUT', { 'if-match': '"0"' });
  await call(
    alice,
    `/v1/companies/${company}/folder-write/installations/${installation}`,
    { dedicated: true },
    'PUT',
    { 'if-match': '"0"' },
  );
  for (const cap of ['stage', 'publish'])
    await call(alice, `${grant(copies)}/write/${cap}`, { installationId: installation }, 'PUT', {
      'if-match': '"0"',
    });
});

test.afterAll(async () => {
  worker?.kill('SIGTERM');
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('member finds duplicates, removes one copy against a kept copy; auditor only reads', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const explore = `/t/${tenant}/c/${company}/worker-pools/folders/explore/${project}`;
  const member = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await member.newPage();
  await signIn(page, 'dave@alpha.test');
  await page.goto(explore);
  const find = page.getByRole('region', { name: 'Find duplicates' });
  await find.getByRole('button', { name: 'Scan for duplicates' }).click();
  await expect(page).toHaveURL(/scan=[0-9a-f-]{36}/);
  await expect
    .poll(
      async () => {
        await page.reload();
        return find.innerText();
      },
      { timeout: 30_000 },
    )
    .toContain('1 group of identical files');
  const group = find.getByRole('region', { name: /Group 1: 2 copies/ });
  await group.getByLabel('Keep plan.md in Docs').check();
  await group.getByLabel('Remove old/plan (1).md from Copies').check();
  await group.getByRole('button', { name: 'Review removals' }).click();
  await expect(group).toContainText('Keep plan.md in Docs');
  await group.getByRole('button', { name: 'Stage removals' }).click();
  await expect(group.getByRole('alert')).toBeFocused();
  await group.getByLabel(/Remove old\/plan \(1\)\.md: type/).fill('plan (1).md');
  await group.getByRole('button', { name: 'Stage removals' }).click();
  await expect(group.getByRole('heading', { name: /Group 1/ })).toBeFocused();
  // Staging removes nothing.
  await access(join(dir, 'copies', 'old', 'plan (1).md'));
  await group.getByRole('link', { name: /Copies: 1 removal/ }).click();
  await expect(page).toHaveURL(/folders\/batches\/[0-9a-f-]{36}$/);
  await expect
    .poll(
      async () => {
        await page.reload();
        return page.getByRole('region', { name: 'Manifest' }).innerText();
      },
      { timeout: 30_000 },
    )
    .toContain('plan (1).md');
  // The manifest lists the path before the installation stages it; publishing opens only once
  // the stage attempt has answered, so wait for that rather than the listing.
  const publish = page.getByRole('region', { name: 'Publish reviewed changes' });
  await expect
    .poll(
      async () => {
        await page.reload();
        return publish.count();
      },
      { timeout: 30_000 },
    )
    .toBe(1);
  await publish.getByLabel(/1\. Delete/).check();
  await publish.getByLabel(/Type plan \(1\)\.md/).fill('plan (1).md');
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
  await expect(access(join(dir, 'copies', 'old', 'plan (1).md'))).rejects.toThrow();
  expect(await readFile(join(dir, 'docs', 'plan.md'), 'utf8')).toBe('the plan\n');
  await page.goto(explore);
  for (const width of [768, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByRole('region', { name: 'Find duplicates' })).toBeVisible();
  }
  expect(
    (await new AxeBuilder({ page }).include('section[aria-labelledby="duplicates-h"]').analyze())
      .violations,
  ).toEqual([]);
  await member.close();

  const auditor = await browser.newContext({ viewport: { width: 375, height: 900 } });
  const ap = await auditor.newPage();
  await signIn(ap, 'carol@alpha.test');
  await writeFile(join(dir, 'copies', 'again.md'), 'the plan\n');
  await ap.goto(explore);
  const seen = ap.getByRole('region', { name: 'Find duplicates' });
  await seen.getByRole('button', { name: 'Scan for duplicates' }).click();
  // Wait for the scan's redirect: reloading first would abandon the submission.
  await expect(ap).toHaveURL(/scan=[0-9a-f-]{36}/);
  await expect
    .poll(
      async () => {
        await ap.reload();
        return seen.innerText();
      },
      { timeout: 30_000 },
    )
    .toContain('your role cannot change files');
  await expect(seen.getByRole('button', { name: 'Review removals' })).toHaveCount(0);
  await auditor.close();
});
