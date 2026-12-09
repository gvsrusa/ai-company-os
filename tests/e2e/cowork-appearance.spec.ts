import { expect, test, type Browser, type ConsoleMessage, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { OIDC } from '../support/env.js';
import { apiOrigin as API, appOrigin, atApp } from './origins.js';

/**
 * Cowork slice 24 — device appearance. Real Keycloak sign-in, real API-backed tenants. The
 * preferences live only in this browser under an opaque per-person key: saving, reloading and
 * resetting must make no API mutation (and there is no preference table to write), a second
 * account in the same browser profile starts from its own settings, and a foreign or suspended
 * tenant URL renders no tenant content and none of the previous person's appearance.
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
  opts: { body?: unknown; tenant?: string; ifMatch?: number } = {},
): Promise<T> {
  const r = await fetch(`${API}${path}`, {
    method: opts.body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${tok}`,
      'content-type': 'application/json',
      ...(opts.tenant ? { 'x-tenant-id': opts.tenant } : {}),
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

const htmlAttr = (page: Page, name: string) =>
  page.evaluate((n) => document.documentElement.getAttribute(n), name);
const bodyBackground = (page: Page) =>
  page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--background').trim(),
  );
const storedAppearance = (page: Page) =>
  page.evaluate(() =>
    Object.keys(localStorage)
      .filter((k) => k.startsWith('aicos.appearance.v2.'))
      .map((k) => ({ key: k, value: localStorage.getItem(k) ?? '' })),
  );

let tenant = '';
let foreignTenant = '';
let tenantName = '';
let carolId = '';

test.beforeAll(async () => {
  const alice = await token('alice@alpha.test');
  const carol = await token('carol@alpha.test');
  tenantName = `Appearance ${run}`;
  tenant = (await call(alice, '/v1/tenants', { body: { slug: `appear-${run}`, name: tenantName } }))
    .id;
  foreignTenant = (
    await call(alice, '/v1/tenants', {
      body: { slug: `appear-x-${run}`, name: `Private ${run}` },
    })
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

async function openAppearance(page: Page) {
  await page.goto(`/t/${tenant}`);
  await page
    .getByRole('navigation', { name: 'Account' })
    .getByRole('link', { name: 'Appearance' })
    .click();
  await expect(page.getByRole('heading', { level: 1, name: 'Appearance' })).toBeVisible();
  await expect(page.getByText('On this device', { exact: true })).toBeVisible();
}

test('save, reload, reset and undo on the keyboard, with no server write', async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await signIn(page, 'alice@alpha.test');
  const writes = watchWrites(page);
  await openAppearance(page);

  // No saved preference: System, Comfortable, Shown; nothing forced on the page.
  await expect(page.getByRole('radio', { name: /^System/ })).toBeChecked();
  await expect(page.getByRole('radio', { name: /^Comfortable/ })).toBeChecked();
  await expect(page.getByRole('radio', { name: /^Shown/ })).toBeChecked();
  expect(await htmlAttr(page, 'data-appearance-mode')).toBeNull();
  // The preview uses this person's real organization and company.
  const preview = page.locator('.appearance-preview');
  await expect(preview).toContainText(tenantName);
  await expect(preview).toContainText(`Acme ${run}`);

  // Native radio keyboard behaviour; the preview follows, the page does not until saved.
  await page.getByRole('radio', { name: /^System/ }).focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('radio', { name: /^Dark/ })).toBeChecked();
  await expect(page.getByRole('radio', { name: /^Dark/ })).toBeFocused();
  await expect(preview).toHaveAttribute('data-mode', 'dark');
  expect(await htmlAttr(page, 'data-appearance-mode')).toBeNull();
  await page.keyboard.press('Tab');
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('radio', { name: /^Compact/ })).toBeChecked();
  await page.keyboard.press('Tab');
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('radio', { name: /^Hidden/ })).toBeChecked();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Save preferences' })).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(page.getByRole('status')).toContainText('Saved on this device.');
  expect(await htmlAttr(page, 'data-appearance-mode')).toBe('dark');
  expect(await htmlAttr(page, 'data-appearance-density')).toBe('compact');
  expect(await bodyBackground(page)).toBe('#0e0e0f');
  await expect(page.getByRole('button', { name: 'Show sidebar' })).toHaveAttribute(
    'aria-expanded',
    'false',
  );

  // Stored under an opaque key, holding only the approved enums and counters.
  const stored = await storedAppearance(page);
  expect(stored).toHaveLength(1);
  expect(stored[0]!.key).not.toContain('alice');
  expect(JSON.parse(stored[0]!.value)).toEqual({
    schemaVersion: 2,
    revision: 1,
    mode: 'dark',
    density: 'compact',
    rail: 'collapsed',
    zoom: 100,
    appText: 14,
    chatText: 15,
    monoText: 12.5,
  });

  // Survives reload for the same person.
  const hydrationMessages: string[] = [];
  const checkHydration = (message: string) => {
    if (/hydrat|did not match|server.rendered|react error #(418|423|425)/i.test(message)) {
      hydrationMessages.push(message);
    }
  };
  page.on('console', (message) => checkHydration(message.text()));
  page.on('pageerror', (error) => checkHydration(error.message));
  await page.reload();
  const contrast = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
  expect(
    contrast.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'),
  ).toEqual([]);
  await expect(page.getByRole('radio', { name: /^Dark/ })).toBeChecked();
  await expect(page.getByRole('radio', { name: /^Compact/ })).toBeChecked();
  expect(await htmlAttr(page, 'data-appearance-mode')).toBe('dark');
  expect(hydrationMessages).toEqual([]);

  // Reset goes back to the defaults on this device and offers Undo.
  await page.getByRole('button', { name: 'Reset to defaults' }).click();
  await expect(page.getByRole('status')).toContainText('Reset to defaults on this device.');
  expect(await htmlAttr(page, 'data-appearance-mode')).toBeNull();
  await expect(page.getByRole('button', { name: 'Hide sidebar' })).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByRole('status')).toContainText('Restored your previous settings.');
  expect(await htmlAttr(page, 'data-appearance-mode')).toBe('dark');

  // A tab holding unsaved choices from an older revision re-reads instead of overwriting. (With
  // nothing unsaved, the editor simply follows the other tab's save.)
  await page.getByRole('radio', { name: /^System/ }).check();
  const other = await context.newPage();
  await other.goto(page.url());
  await other.getByRole('radio', { name: /^Light/ }).check();
  await other.getByRole('button', { name: 'Save preferences' }).click();
  await expect(other.getByRole('status')).toContainText('Saved on this device.');
  await expect(page.getByRole('radio', { name: /^System/ })).toBeChecked();
  await page.getByRole('button', { name: 'Save preferences' }).click();
  // Scoped to the editor: Next.js keeps its own route announcer (also role="alert") on every page.
  await expect(
    page.getByRole('form', { name: 'Appearance on this device' }).getByRole('alert'),
  ).toContainText('changed in another tab');
  await expect(page.getByRole('radio', { name: /^Light/ })).toBeChecked();
  await other.close();

  await page.getByRole('button', { name: 'Reset to defaults' }).click();
  expect(writes).toEqual([]);
  await context.close();
});

test('legible at 375/768/1440, 200% zoom, forced colours and a coarse pointer', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await signIn(page, 'alice@alpha.test');
  await openAppearance(page);
  // 720 CSS px is a 1440 px window at 200% zoom.
  for (const width of [375, 720, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByRole('heading', { level: 1, name: 'Appearance' })).toBeVisible();
    await expect(page.getByText('On this device', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Save preferences' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  }
  const serious = async (disableRules: string[] = []) =>
    (
      await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
        .disableRules(disableRules)
        .analyze()
    ).violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  // The dark preview on a light page, with Increase Contrast: axe measures the real colours.
  await page.emulateMedia({ contrast: 'more' });
  await page.getByRole('radio', { name: /^Dark/ }).check();
  await expect(page.getByRole('radio', { name: /^Dark/ })).toBeChecked();
  await expect(page.getByRole('button', { name: 'Save preferences' })).toBeEnabled();
  expect(await serious()).toEqual([]);
  // Forced colours: the browser paints system colours. axe's color-contrast reads
  // -webkit-text-fill-color, which Chromium leaves at the author value under forced colours, so
  // it would compare the dark preview's #ededee with the forced Canvas. Measure what is painted.
  await page.emulateMedia({ forcedColors: 'active', contrast: 'more' });
  expect(await serious(['color-contrast'])).toEqual([]);
  const painted = await page.evaluate(() => {
    const rgb = (c: string) => (c.match(/\d+(\.\d+)?/g) ?? []).slice(0, 3).map(Number);
    const lum = (c: string) => {
      const [r = 0, g = 0, b = 0] = rgb(c).map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const bg = getComputedStyle(document.querySelector('.appearance-preview')!).backgroundColor;
    return [...document.querySelectorAll('.appearance-preview :is(span, dt, dd, p, h3, li)')]
      .filter((e) => e.textContent?.trim())
      .map((e) => {
        const [hi, lo] = [lum(getComputedStyle(e).color), lum(bg)].sort((a, b) => b - a);
        return (hi! + 0.05) / (lo! + 0.05);
      });
  });
  expect(painted.length).toBeGreaterThan(0);
  expect(Math.min(...painted)).toBeGreaterThanOrEqual(4.5);
  await context.close();

  const touch = await browser.newContext({
    viewport: { width: 768, height: 1024 },
    hasTouch: true,
    isMobile: true,
  });
  const tablet = await touch.newPage();
  await signIn(tablet, 'alice@alpha.test');
  await tablet.goto(`/t/${tenant}/settings/appearance`);
  for (const name of [/^System/, /^Compact/, /^Hidden/]) {
    const box = await tablet
      .locator('label', { has: tablet.getByRole('radio', { name }) })
      .boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
  }
  await touch.close();
});

async function signOut(page: Page) {
  const errors: string[] = [];
  const onConsole = (message: ConsoleMessage) => {
    if (message.type() === 'error') errors.push(message.text());
  };
  page.on('console', onConsole);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/signed-out/);
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  page.off('console', onConsole);
  expect(errors).toEqual([]);
}

test('a second account, a foreign tenant and a suspended membership see none of it', async ({
  browser,
}: {
  browser: Browser;
}) => {
  test.setTimeout(180_000);
  // One browser profile shared by two people.
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const writes = watchWrites(page);
  await signIn(page, 'alice@alpha.test');
  await openAppearance(page);
  await page.getByRole('radio', { name: /^Dark/ }).check();
  await page.getByRole('button', { name: 'Save preferences' }).click();
  await expect(page.getByRole('status')).toContainText('Saved on this device.');
  await signOut(page);
  expect(await htmlAttr(page, 'data-appearance-mode')).toBeNull();

  await signIn(page, 'carol@alpha.test');
  await page.goto(`/t/${tenant}`);
  expect(await htmlAttr(page, 'data-appearance-mode')).toBeNull();
  await openAppearance(page);
  await expect(page.getByRole('radio', { name: /^System/ })).toBeChecked();
  await page.getByRole('radio', { name: /^Light/ }).check();
  await page.getByRole('button', { name: 'Save preferences' }).click();
  await expect(page.getByRole('status')).toContainText('Saved on this device.');
  expect(await htmlAttr(page, 'data-appearance-mode')).toBe('light');
  const keys = (await storedAppearance(page)).map((s) => s.key);
  expect(new Set(keys).size).toBe(2); // Alice's and Carol's, side by side, neither applied to the other.

  // A tenant Carol does not belong to: no tenant content, no appearance applied.
  await page.goto(`/t/${foreignTenant}/settings/appearance`);
  await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('Appearance');
  await expect(page.locator('body')).not.toContainText(`Private ${run}`);
  expect(await htmlAttr(page, 'data-appearance-mode')).toBeNull();

  // Suspended between loads: the reload shows no tenant content and none of the appearance.
  const alice = await token('alice@alpha.test');
  const members = await call<{ items: { userId: string; version: number }[] }>(
    alice,
    `/v1/tenants/${tenant}/members`,
  );
  const version = members.items.find((m) => m.userId === carolId)!.version;
  await call(alice, `/v1/tenants/${tenant}/members/${carolId}/suspension`, {
    body: { reason: 'Appearance e2e' },
    ifMatch: version,
  });
  await page.goto(`/t/${tenant}/settings/appearance`);
  await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('Appearance');
  await expect(page.locator('body')).not.toContainText(`Acme ${run}`);
  expect(await htmlAttr(page, 'data-appearance-mode')).toBeNull();

  // Only the sign-out form posts; appearance changes made no server write.
  expect(writes.filter((w) => !w.includes('/auth/logout'))).toEqual([]);
  await context.close();
});
