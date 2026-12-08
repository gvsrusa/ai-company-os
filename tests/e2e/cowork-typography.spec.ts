import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { OIDC } from '../support/env.js';
import { apiOrigin as API, appOrigin, atApp } from './origins.js';

/**
 * Cowork slice 24b — zoom and text sizes on this device. Real Keycloak sign-in, real API-backed
 * tenants. Choices live only in this browser under the person's opaque key: saving, reloading,
 * resetting and undoing make no API mutation; a slice 24 (version 1) record is upgraded in place;
 * a second account, a foreign tenant URL and a suspended membership show none of it; and at the
 * largest zoom and text size the tenant, the terms and the actions stay reachable.
 */
const run = Date.now().toString(36);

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
  opts: { body?: unknown; ifMatch?: number } = {},
): Promise<T> {
  const r = await fetch(`${API}${path}`, {
    method: opts.body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${tok}`,
      'content-type': 'application/json',
      ...(opts.ifMatch !== undefined ? { 'if-match': `"${opts.ifMatch}"` } : {}),
    },
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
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

async function signOut(page: Page) {
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/signed-out/);
}

/** Every request that could change server state: anything but GET/HEAD to the app or the API. */
function watchWrites(page: Page) {
  const writes: string[] = [];
  page.on('request', (r) => {
    const origin = new URL(r.url()).origin;
    if ((origin === appOrigin || origin === API) && !['GET', 'HEAD'].includes(r.method())) {
      writes.push(`${r.method()} ${r.url()}`);
    }
  });
  return writes;
}

/**
 * The save/reset announcement. The zoom readout is an <output> (implicit role "status", muted
 * with aria-live="off"), so the explicit live region is singled out by its role attribute.
 */
const saved = (page: Page) => page.locator('[role="status"]');
const htmlAttr = (page: Page, name: string) =>
  page.evaluate((n) => document.documentElement.getAttribute(n), name);
const stored = (page: Page, version: 1 | 2) =>
  page.evaluate(
    (prefix) =>
      Object.keys(localStorage)
        .filter((k) => k.startsWith(prefix))
        .map((k) => ({ key: k, value: JSON.parse(localStorage.getItem(k) ?? 'null') as unknown })),
    `aicos.appearance.v${version}.`,
  );

let tenant = '';
let tenantName = '';
let foreignTenant = '';
let carolId = '';

test.beforeAll(async () => {
  const alice = await token('alice@alpha.test');
  const carol = await token('carol@alpha.test');
  tenantName = `Typography ${run}`;
  tenant = (await call(alice, '/v1/tenants', { body: { slug: `type-${run}`, name: tenantName } }))
    .id;
  foreignTenant = (
    await call(alice, '/v1/tenants', { body: { slug: `type-x-${run}`, name: `Private ${run}` } })
  ).id;
  await call(alice, `/v1/tenants/${tenant}/companies`, {
    body: { slug: 'acme', name: `Acme ${run}` },
  });
  const inv = await call<{ code: string }>(alice, `/v1/tenants/${tenant}/invitations`, {
    body: { role: 'member' },
  });
  await call(carol, '/v1/invitations/redeem', { body: { code: inv.code } });
  carolId = (await call(carol, '/v1/me')).id;
});

async function openTypography(page: Page) {
  await page.goto(`/t/${tenant}/settings/appearance`);
  await page.getByRole('link', { name: 'Zoom and text size' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Zoom and text size' })).toBeVisible();
  await expect(page.getByText('On this device', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Zoom in' })).toBeEnabled();
}

test('save, reopen, reset and undo on the keyboard, with no server write', async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await signIn(page, 'alice@alpha.test');
  const writes = watchWrites(page);
  await openTypography(page);

  // Defaults: 100%, 14/15/12.5 px; nothing applied to the page.
  await expect(page.locator('output')).toHaveText('100%');
  await expect(page.getByLabel('App text')).toHaveValue('14');
  await expect(page.getByLabel('Chat messages')).toHaveValue('15');
  await expect(page.getByLabel('Code and ids')).toHaveValue('12.5');
  await expect(page.getByRole('button', { name: 'Reset to defaults' })).toBeDisabled();
  expect(await htmlAttr(page, 'data-appearance-zoom')).toBeNull();

  // Zoom in to the maximum with the keyboard; the preview follows, the page waits for Save.
  await page.getByRole('button', { name: 'Zoom in' }).focus();
  for (let i = 0; i < 5; i++) await page.keyboard.press('Enter');
  await expect(page.locator('output')).toHaveText('150%');
  await expect(page.getByRole('button', { name: 'Zoom in' })).toBeDisabled();
  await expect(page.getByRole('slider', { name: 'Zoom' })).toHaveValue('150');
  expect(await htmlAttr(page, 'data-appearance-zoom')).toBeNull();
  // The range moves by its native arrow keys too.
  await page.getByRole('slider', { name: 'Zoom' }).focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('output')).toHaveText('140%');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('output')).toHaveText('150%');
  // Native selects (keyboard selection differs by platform, so the value is set directly).
  await page.getByLabel('App text').selectOption('16');
  await page.getByLabel('Chat messages').selectOption('18');
  await page.getByLabel('Code and ids').selectOption('14');
  const preview = page.locator('.appearance-type-preview');
  await expect(preview).toHaveAttribute('data-text', '16');
  await expect(preview).toContainText('Up to $12.40');
  await page.getByRole('button', { name: 'Save preferences' }).focus();
  await page.keyboard.press('Enter');

  await expect(saved(page)).toContainText('Saved on this device.');
  expect(await htmlAttr(page, 'data-appearance-zoom')).toBe('150');
  expect(await htmlAttr(page, 'data-appearance-text')).toBe('16');
  expect(await htmlAttr(page, 'data-appearance-chat')).toBe('18');
  expect(await htmlAttr(page, 'data-appearance-mono')).toBe('14');
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(
    '24px',
  );
  const [record] = await stored(page, 2);
  expect(record!.key).not.toContain('alice');
  expect(record!.value).toEqual({
    schemaVersion: 2,
    revision: 1,
    mode: 'system',
    density: 'comfortable',
    rail: 'expanded',
    zoom: 150,
    appText: 16,
    chatText: 18,
    monoText: 14,
  });

  // Reopen: the same person on the same device keeps the choices.
  await page.reload();
  await expect(page.locator('output')).toHaveText('150%');
  await expect(page.getByLabel('App text')).toHaveValue('16');
  expect(await htmlAttr(page, 'data-appearance-zoom')).toBe('150');

  // Reset asks first; Cancel keeps everything.
  await page.getByRole('button', { name: 'Reset to defaults' }).focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('alertdialog', { name: 'Reset zoom and text size?' });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('button', { name: 'Reset to defaults' })).toBeFocused();
  expect(await htmlAttr(page, 'data-appearance-zoom')).toBe('150');

  // Confirmed reset restores the four choices only, and offers Undo.
  await page.keyboard.press('Enter');
  await dialog.getByRole('button', { name: 'Reset', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(saved(page)).toContainText('back to their defaults');
  expect(await htmlAttr(page, 'data-appearance-zoom')).toBeNull();
  expect(await htmlAttr(page, 'data-appearance-text')).toBeNull();
  await page.getByRole('button', { name: 'Undo' }).focus();
  await page.keyboard.press('Enter');
  await expect(saved(page)).toContainText('Restored your previous zoom');
  expect(await htmlAttr(page, 'data-appearance-zoom')).toBe('150');

  // The Appearance page's choices merge into the same record without dropping these.
  await page.goto(`/t/${tenant}/settings/appearance`);
  await page.getByRole('radio', { name: /^Dark/ }).check();
  await page.getByRole('button', { name: 'Save preferences' }).click();
  await expect(saved(page)).toContainText('Saved on this device.');
  expect(await htmlAttr(page, 'data-appearance-zoom')).toBe('150');
  expect(await htmlAttr(page, 'data-appearance-mode')).toBe('dark');

  // A stale tab editing a different field re-reads instead of overwriting.
  const other = await context.newPage();
  await other.goto(`/t/${tenant}/settings/appearance/typography`);
  await other.getByLabel('Chat messages').selectOption('14'); // edited from the current revision
  await page.getByRole('radio', { name: /^Light/ }).check();
  await page.getByRole('button', { name: 'Save preferences' }).click();
  await expect(saved(page)).toContainText('Saved on this device.');
  await other.getByRole('button', { name: 'Save preferences' }).click();
  await expect(
    other.getByRole('alert').filter({ hasText: 'changed in another tab' }),
  ).toBeVisible();
  await expect(other.getByLabel('Chat messages')).toHaveValue('18');
  await other.close();

  expect(writes).toEqual([]);
  await context.close();
});

test('largest zoom and text stay usable at 375 px, 200% browser zoom and on touch', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await signIn(page, 'alice@alpha.test');
  await openTypography(page);
  await page.getByLabel('App text').selectOption('16');
  for (let i = 0; i < 5; i++) await page.getByRole('button', { name: 'Zoom in' }).click();
  await page.getByRole('button', { name: 'Save preferences' }).click();
  await expect(saved(page)).toContainText('Saved on this device.');

  // 720 CSS px is a 1440 px window at 200% browser zoom.
  for (const width of [375, 720, 768, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/t/${tenant}/settings/appearance/typography`);
    await expect(page.getByRole('heading', { level: 1, name: 'Zoom and text size' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    for (const name of ['Save preferences', 'Reset to defaults']) {
      const button = page.getByRole('button', { name });
      await button.scrollIntoViewIfNeeded();
      await expect(button).toBeVisible();
    }
    // The decision terms and cost read in full in the preview.
    await expect(page.locator('.appearance-type-preview')).toContainText('Up to $12.40');
    // The tenant stays identifiable from the shell at this scale.
    await page.goto(`/t/${tenant}`);
    await expect(page.getByText(tenantName).first()).toBeAttached();
  }

  // The reset confirmation's Cancel and Reset stay reachable at the largest scale.
  await page.setViewportSize({ width: 375, height: 700 });
  await page.goto(`/t/${tenant}/settings/appearance/typography`);
  await page.getByRole('button', { name: 'Reset to defaults' }).click();
  const dialog = page.getByRole('alertdialog');
  for (const name of ['Cancel', 'Reset']) {
    const b = dialog.getByRole('button', { name, exact: true });
    await b.scrollIntoViewIfNeeded();
    await expect(b).toBeVisible();
  }
  await page.keyboard.press('Escape');

  await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
  const audit = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(audit.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual(
    [],
  );
  await context.close();

  const touch = await browser.newContext({
    viewport: { width: 768, height: 1024 },
    hasTouch: true,
    isMobile: true,
  });
  const tablet = await touch.newPage();
  await signIn(tablet, 'alice@alpha.test');
  await tablet.goto(`/t/${tenant}/settings/appearance/typography`);
  for (const name of ['Zoom out', 'Zoom in']) {
    const box = await tablet.getByRole('button', { name }).boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(36);
  }
  const select = await tablet.getByLabel('App text').boundingBox();
  expect(select?.height ?? 0).toBeGreaterThanOrEqual(44);
  await touch.close();
});

test('a version 1 record is kept and upgraded in place', async ({ browser }) => {
  test.setTimeout(120_000);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await signIn(page, 'alice@alpha.test');
  await page.goto(`/t/${tenant}/settings/appearance`);
  // A fresh context has no saved record; the active person key is written once the page applies
  // (possibly default) preferences, and is all a version 1 record needs.
  await page.waitForFunction(() => localStorage.getItem('aicos.appearance.active') !== null);
  // Turn this person's record back into what slice 24 wrote.
  await page.evaluate(() => {
    const person = localStorage.getItem('aicos.appearance.active');
    if (!person) throw new Error('no active appearance person on this device');
    localStorage.removeItem(`aicos.appearance.v2.${person}`);
    localStorage.setItem(
      `aicos.appearance.v1.${person}`,
      JSON.stringify({
        schemaVersion: 1,
        revision: 9,
        mode: 'dark',
        density: 'compact',
        rail: 'expanded',
      }),
    );
  });
  await page.reload();
  await expect(page.getByRole('radio', { name: /^Dark/ })).toBeChecked();
  await expect(page.getByRole('radio', { name: /^Compact/ })).toBeChecked();
  expect(await htmlAttr(page, 'data-appearance-mode')).toBe('dark');
  expect(await stored(page, 1)).toEqual([]);
  const [upgraded] = await stored(page, 2);
  expect(upgraded!.value).toMatchObject({ schemaVersion: 2, revision: 9, mode: 'dark', zoom: 100 });
  await context.close();
});

test('a second account, a foreign tenant and a suspended membership see none of it', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const writes = watchWrites(page);
  await signIn(page, 'alice@alpha.test');
  await openTypography(page);
  for (let i = 0; i < 3; i++) await page.getByRole('button', { name: 'Zoom in' }).click();
  await page.getByRole('button', { name: 'Save preferences' }).click();
  await expect(saved(page)).toContainText('Saved on this device.');
  expect(await htmlAttr(page, 'data-appearance-zoom')).not.toBeNull();
  await signOut(page);
  expect(await htmlAttr(page, 'data-appearance-zoom')).toBeNull();

  await signIn(page, 'carol@alpha.test');
  await page.goto(`/t/${tenant}`);
  expect(await htmlAttr(page, 'data-appearance-zoom')).toBeNull();
  expect(await htmlAttr(page, 'data-appearance-text')).toBeNull();
  await openTypography(page);
  await expect(page.locator('output')).toHaveText('100%');

  await page.goto(`/t/${foreignTenant}/settings/appearance/typography`);
  await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('Zoom and text size');
  await expect(page.locator('body')).not.toContainText(`Private ${run}`);
  expect(await htmlAttr(page, 'data-appearance-zoom')).toBeNull();

  const alice = await token('alice@alpha.test');
  const members = await call<{ items: { userId: string; version: number }[] }>(
    alice,
    `/v1/tenants/${tenant}/members`,
  );
  const version = members.items.find((m) => m.userId === carolId)!.version;
  await call(alice, `/v1/tenants/${tenant}/members/${carolId}/suspension`, {
    body: { reason: 'Typography e2e' },
    ifMatch: version,
  });
  await page.goto(`/t/${tenant}/settings/appearance/typography`);
  await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('Zoom and text size');
  await expect(page.locator('body')).not.toContainText(`Acme ${run}`);
  expect(await htmlAttr(page, 'data-appearance-zoom')).toBeNull();

  expect(writes.filter((w) => !w.includes('/auth/logout'))).toEqual([]);
  await context.close();
});
