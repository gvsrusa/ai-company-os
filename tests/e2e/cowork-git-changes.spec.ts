import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { OIDC } from '../support/env.js';
import { apiOrigin as API, atApp, serverEnv } from './origins.js';

/**
 * Cowork 10c (ADR-0235): a member inspects a granted folder holding a repository and a linked
 * worktree, switches worktrees, reviews the exact diff, stages one path, then discards a working
 * change after reading what is lost. The sibling worktree and every ref stay as they were. An
 * auditor sees the worktrees but cannot change them. Real Keycloak, real API, the real private
 * worker binary on a temp repository.
 */
const run = Date.now().toString(36);
const code = randomUUID();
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

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=E2E',
      '-c',
      'user.email=e2e@example.test',
      '-c',
      'init.defaultBranch=main',
      ...args,
    ],
    {
      cwd,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    },
  ).toString();
}

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const alice = await token('alice@alpha.test');
  tenant = (await call(alice, '/v1/tenants', { slug: `git-${run}`, name: `Git ${run}` })).id;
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
  dir = await mkdtemp(join(tmpdir(), 'aicos-e2e-git-'));
  await mkdir(join(dir, 'code', 'app'), { recursive: true });
  git(join(dir, 'code', 'app'), 'init', '-q');
  await writeFile(join(dir, 'code', 'app', 'notes.md'), 'first line\n');
  await writeFile(join(dir, 'code', 'app', 'draft.md'), 'keep me\n');
  git(join(dir, 'code', 'app'), 'add', '.');
  git(join(dir, 'code', 'app'), 'commit', '-qm', 'first');
  git(join(dir, 'code', 'app'), 'worktree', 'add', '-q', '../review');
  await writeFile(join(dir, 'code', 'app', 'notes.md'), 'first line\nsecond line\n');
  await writeFile(join(dir, 'code', 'app', 'draft.md'), 'scratch that\n');
  await writeFile(
    join(dir, 'roots.json'),
    JSON.stringify([
      { handle: code, label: 'Code', path: join(dir, 'code'), generation: 1, write: true },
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
  const grant = `/v1/projects/${project}/folder-grants/${code}`;
  await call(alice, grant, { access: 'read' }, 'PUT', { 'if-match': '"0"' });
  await call(
    alice,
    `/v1/companies/${company}/folder-write/installations/${installation}`,
    { dedicated: true },
    'PUT',
    { 'if-match': '"0"' },
  );
  await call(alice, `${grant}/write/publish`, { installationId: installation }, 'PUT', {
    'if-match': '"0"',
  });
});

test.afterAll(async () => {
  worker?.kill('SIGTERM');
  if (dir) await rm(dir, { recursive: true, force: true });
});

test('member reviews and stages one path, discards a change; auditor only inspects', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const explore = `/t/${tenant}/c/${company}/worker-pools/folders/explore/${project}`;
  const refs = git(join(dir, 'code', 'app'), 'for-each-ref', '--format=%(refname) %(objectname)');
  const sibling = await readFile(join(dir, 'code', 'app', '.git', 'worktrees', 'review', 'index'));
  const member = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await member.newPage();
  await signIn(page, 'dave@alpha.test');
  await page.goto(explore);
  const panel = page.getByRole('region', { name: 'Git changes' });
  await panel.getByRole('button', { name: 'Inspect Git worktrees' }).click();
  await expect(page).toHaveURL(/git=[0-9a-f-]{36}/);
  await expect
    .poll(
      async () => {
        await page.reload();
        return panel.innerText();
      },
      { timeout: 30_000 },
    )
    .toContain('Branch main');
  const worktrees = panel.getByRole('navigation', { name: 'Worktrees' });
  await expect(worktrees.getByRole('link')).toHaveCount(2);
  await expect(panel).toContainText(/0 staged, 2 unstaged/);
  await panel.getByLabel('Select notes.md').check();
  await panel.getByRole('button', { name: 'Review stage (1)' }).click();
  await expect(panel.getByRole('heading', { name: /Stage these working changes/ })).toBeFocused();
  await expect(panel.getByRole('region', { name: /notes\.md: .* scrollable/ })).toContainText(
    'second line',
  );
  await panel.getByRole('button', { name: 'Stage 1 path' }).click();
  await panel.getByRole('link', { name: 'See each path’s outcome' }).click();
  await expect
    .poll(
      async () => {
        await page.reload();
        return panel.innerText();
      },
      { timeout: 30_000 },
    )
    .toContain('Applied');
  expect(git(join(dir, 'code', 'app'), 'diff', '--cached', '--name-only')).toBe('notes.md\n');

  // Discard names what is lost and the version it returns to.
  await page.goto(explore);
  await panel.getByRole('button', { name: 'Inspect Git worktrees' }).click();
  // Wait for the inspection's redirect: reloading first would abandon the submission.
  await expect(page).toHaveURL(/git=[0-9a-f-]{36}/);
  await expect
    .poll(
      async () => {
        await page.reload();
        return panel.innerText();
      },
      { timeout: 30_000 },
    )
    .toContain('1 staged, 1 unstaged');
  await panel.getByLabel('Select draft.md').check();
  await panel.getByRole('button', { name: 'Review discard (1)' }).click();
  await expect(panel).toContainText('The working change shown below is lost.');
  await panel.getByRole('button', { name: 'Discard 1 path' }).click();
  await panel.getByRole('link', { name: 'See each path’s outcome' }).click();
  await expect
    .poll(
      async () => {
        await page.reload();
        return panel.innerText();
      },
      { timeout: 30_000 },
    )
    .toContain('Applied');
  expect(await readFile(join(dir, 'code', 'app', 'draft.md'), 'utf8')).toBe('keep me\n');
  expect(await readFile(join(dir, 'code', 'app', '.git', 'worktrees', 'review', 'index'))).toEqual(
    sibling,
  );
  expect(git(join(dir, 'code', 'app'), 'for-each-ref', '--format=%(refname) %(objectname)')).toBe(
    refs,
  );
  for (const width of [768, 375]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(panel).toBeVisible();
  }
  expect(
    (await new AxeBuilder({ page }).include('section[aria-labelledby="git-h"]').analyze())
      .violations,
  ).toEqual([]);
  await member.close();

  const auditor = await browser.newContext({ viewport: { width: 375, height: 900 } });
  const ap = await auditor.newPage();
  await signIn(ap, 'carol@alpha.test');
  await ap.goto(explore);
  const seen = ap.getByRole('region', { name: 'Git changes' });
  await seen.getByRole('button', { name: 'Inspect Git worktrees' }).click();
  await expect(ap).toHaveURL(/git=[0-9a-f-]{36}/);
  await expect
    .poll(
      async () => {
        await ap.reload();
        return seen.innerText();
      },
      { timeout: 30_000 },
    )
    .toContain('you can inspect only');
  await expect(seen.getByRole('button', { name: /Review stage/ })).toHaveCount(0);
  await auditor.close();
});
