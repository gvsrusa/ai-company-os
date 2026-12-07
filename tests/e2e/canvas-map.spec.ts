import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { apiOrigin as API, atApp } from './origins.js';
import { OIDC } from '../support/env.js';

/**
 * Canvas map (ADR-0215, docs/design/canvas-map.md): selection is `?node=`, a click is a soft
 * navigation (the map stays, the inspector changes), Back restores the previous selection,
 * Layers is a disclosure and Tab reaches the nodes. Real stack: Keycloak, the API and the web
 * BFF; the data is created through the API as Alice.
 */
const run = Date.now().toString(36);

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

test('the map selects nodes through the URL, keeps Back working and is keyboard reachable', async ({
  page,
}) => {
  const bearer = await token();
  let tenant = '';
  const call = async <T = { id: string; version: number }>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...(tenant ? { 'X-Tenant-Id': tenant } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await res.json().catch(() => null)) as T;
    expect(res.ok, `${method} ${path}: ${res.status} ${JSON.stringify(json)}`).toBe(true);
    return json;
  };
  tenant = (await call('POST', '/v1/tenants', { slug: `map-${run}`, name: `Map ${run}` })).id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;
  const project = (
    await call('POST', `/v1/companies/${company}/projects`, { slug: 'web', name: 'Web' })
  ).id;
  const agent = (
    await call('POST', `/v1/companies/${company}/agents`, {
      slug: 'rae',
      name: 'Rae',
      roleTitle: 'Analyst',
      instructions: 'Answer in one short sentence.',
      allowedTools: [],
      modelRoutes: ['ollama:qwen3:4b'],
    })
  ).id;
  const first = (
    await call('POST', `/v1/projects/${project}/tasks`, {
      title: 'Rank three export markets',
      acceptanceCriteria: ['Names three markets'],
    })
  ).id;
  const second = (
    await call('POST', `/v1/projects/${project}/tasks`, { title: 'Set export price lists' })
  ).id;
  await call('POST', `/v1/tasks/${second}/dependencies`, {
    dependsOnTaskId: first,
    reason: 'Prices follow the chosen markets',
  });

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);
  await page.setViewportSize({ width: 1440, height: 900 });

  // Reachable from the sidebar; the company is selected by default.
  await page.goto(`/t/${tenant}`);
  await page
    .getByRole('navigation', { name: 'Workspace' })
    .getByRole('link', { name: 'Map' })
    .click();
  await expect(page).toHaveURL(new RegExp(`/t/${tenant}/map$`));
  const heading = page.getByRole('heading', { level: 1 });
  await expect(heading).toHaveText('Acme');
  const map = page.getByRole('region', { name: /^Map of the company/ });

  // Select the AI employee: the URL and the inspector change, the map stays.
  const rae = map.getByRole('link', { name: /AI employee, Analyst, Rae/ });
  await rae.focus(); // focusing an off-screen node pans it into view
  await rae.click();
  await expect(page).toHaveURL(new RegExp(`node=agent:${agent}`));
  await expect(heading).toHaveText('Rae');
  await expect(rae).toHaveAttribute('aria-current', 'true');
  await expect(page.getByRole('heading', { name: 'Limits per run' })).toBeVisible();

  // Select a task: its waits-on dependency shows, with the link to the full review flow.
  const task = map.getByRole('link', { name: /Set export price lists/ });
  await task.focus();
  await task.click();
  await expect(page).toHaveURL(new RegExp(`node=task:${second}`));
  await expect(heading).toHaveText('Set export price lists');
  await expect(page.getByRole('link', { name: 'Open full page' })).toHaveAttribute(
    'href',
    `/t/${tenant}/task/${second}`,
  );
  await expect(page.getByRole('complementary')).toContainText('Rank three export markets');

  // Back restores the previous selection.
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`node=agent:${agent}`));
  await expect(heading).toHaveText('Rae');

  // Layers is a disclosure (button and L key).
  const layers = page.getByRole('button', { name: /^Layers/ });
  await expect(layers).toHaveAttribute('aria-expanded', 'false');
  await layers.click();
  await expect(layers).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('navigation', { name: 'Layers' })).toBeVisible();
  await page.keyboard.press('l');
  await expect(layers).toHaveAttribute('aria-expanded', 'false');

  // Escape closes Layers at any width, returning focus to its button.
  await layers.click();
  await page.keyboard.press('Escape');
  await expect(layers).toHaveAttribute('aria-expanded', 'false');
  await expect(layers).toBeFocused();

  // Single-key shortcuts do nothing while focus is in the details (WCAG 2.1.4).
  const zoomOut = page.getByRole('group', { name: 'Zoom' }).locator('output');
  const level = await zoomOut.textContent();
  await page.getByRole('complementary').getByRole('link', { name: 'Open full page' }).focus();
  await page.keyboard.press('+');
  await page.keyboard.press('l');
  await expect(zoomOut).toHaveText(level ?? '');
  await expect(layers).toHaveAttribute('aria-expanded', 'false');

  // A new selection's details start at their top.
  await page.getByRole('complementary').evaluate((e) => {
    e.scrollTop = 400;
  });
  const projectNode = map.getByRole('link', { name: /^Project, Web/ });
  await projectNode.focus();
  await projectNode.click();
  await expect(heading).toHaveText('Web');
  await expect.poll(() => page.getByRole('complementary').evaluate((e) => e.scrollTop)).toBe(0);
  await page.goBack();
  await expect(heading).toHaveText('Rae');

  // Tab reaches the map itself after the Layers button, then its nodes in reading order.
  await layers.focus();
  await page.keyboard.press('Tab');
  await expect(map).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(map.getByRole('link', { name: /^Company, Acme/ })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(map.getByRole('link', { name: /^Project, Web/ })).toBeFocused();

  // Zoom keys and the zoom label.
  const zoom = page.getByRole('group', { name: 'Zoom' }).locator('output');
  const before = await zoom.textContent();
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await expect(zoom).not.toHaveText(before ?? '');

  // A direct link opens the node; no sideways scroll at the three widths.
  await page.goto(`/t/${tenant}/map?node=task:${first}`);
  await expect(heading).toHaveText('Rank three export markets');
  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  }
  // Phone: the details sheet at full height takes the map out of the tab order; Escape folds
  // it back and returns focus to its handle.
  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByRole('button', { name: 'Details full height' }).click();
  await expect(page.locator('.cmap')).toHaveAttribute('data-sheet', 'full');
  expect(await page.locator('.cmap-stage').evaluate((e) => (e as HTMLElement).inert)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.locator('.cmap')).toHaveAttribute('data-sheet', 'half');
  await expect(page.getByRole('button', { name: 'Details full height' })).toBeFocused();
  expect(await page.locator('.cmap-stage').evaluate((e) => (e as HTMLElement).inert)).toBe(false);
  // Map only folds the sheet to its handle; focus moves to "Show details", which names the
  // selection and reports the details as collapsed.
  await page.getByRole('button', { name: 'Map only' }).click();
  await expect(page.locator('.cmap')).toHaveAttribute('data-sheet', 'map');
  const show = page.getByRole('button', { name: 'Show details: Rank three export markets' });
  await expect(show).toBeFocused();
  await expect(show).toHaveAttribute('aria-expanded', 'false');
  await expect(show).toHaveAttribute('aria-controls', 'cmap-ins-body');
  await show.click();
  await expect(page.locator('.cmap')).toHaveAttribute('data-sheet', 'half');
  await page.setViewportSize({ width: 1440, height: 900 });

  const audit = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(
    audit.violations
      .filter((v) => v.impact === 'critical' || v.impact === 'serious')
      .map((v) => `${v.id}: ${v.help}`),
  ).toEqual([]);
});

/**
 * ADR-0216: the map's data reads and its one action. Executed approvals are counted from the
 * approval-requests read, the AI employee's history comes from `/v1/agents/{id}/runs`, the
 * month's spend from the spend-limit read, and "Give <agent> a task" creates a task, makes it
 * ready and starts a real run (local Ollama `qwen3:4b`), then selects the task on the map.
 */
test('the map counts executed approvals, shows month spend and gives an agent a task', async ({
  page,
}) => {
  const bearer = await token();
  let tenant = '';
  const call = async <T = { id: string; version: number }>(
    method: string,
    path: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ): Promise<T> => {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...(tenant ? { 'X-Tenant-Id': tenant } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...extra,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await res.json().catch(() => null)) as T;
    expect(res.ok, `${method} ${path}: ${res.status} ${JSON.stringify(json)}`).toBe(true);
    return json;
  };
  tenant = (await call('POST', '/v1/tenants', { slug: `mapgive-${run}`, name: `Give ${run}` })).id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;
  const project = (
    await call('POST', `/v1/companies/${company}/projects`, { slug: 'web', name: 'Web' })
  ).id;
  await call(
    'PUT',
    `/v1/companies/${company}/execution-policy`,
    {
      allowedTools: [],
      allowedModelRoutes: ['ollama:qwen3:4b'],
      maxSteps: 3,
      maxToolCalls: 0,
      maxTotalTokens: 20_000,
      maxDurationSeconds: 300,
    },
    { 'If-Match': '"0"' },
  );
  const limit = await call<{ version: number }>('GET', `/v1/projects/${project}/spend-limit`);
  await call(
    'PUT',
    `/v1/projects/${project}/spend-limit`,
    { limitMicros: 5_000_000 },
    { 'If-Match': `"${limit.version}"` },
  );
  const agent = (
    await call('POST', `/v1/companies/${company}/agents`, {
      slug: 'rae',
      name: 'Rae',
      roleTitle: 'Analyst',
      instructions: 'Answer in one short sentence.',
      allowedTools: [],
      modelRoutes: ['ollama:qwen3:4b'],
    })
  ).id;
  // An employee whose only model the policy does not allow: the action says why it is missing.
  const blocked = (
    await call('POST', `/v1/companies/${company}/agents`, {
      slug: 'max',
      name: 'Max',
      roleTitle: 'Writer',
      instructions: 'Write.',
      allowedTools: [],
      modelRoutes: ['ollama:gemma4:latest'],
    })
  ).id;

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);
  await page.setViewportSize({ width: 1440, height: 900 });
  const heading = page.getByRole('heading', { level: 1 });
  const details = page.getByRole('complementary');

  // Approvals: the executed count is on the map and in the frame's details (none yet here).
  await page.goto(`/t/${tenant}/map?node=approvals`);
  await expect(heading).toHaveText('Approvals');
  const map = page.getByRole('region', { name: /^Map of the company/ });
  await expect(map.getByText('Executed', { exact: true })).toBeVisible();
  await expect(details.getByRole('heading', { name: /^Executed/ })).toBeVisible();
  await expect(details).toContainText('Nothing executed yet.');
  await expect(details).toContainText('0 executed.');

  // Month-to-date spend against the limit, on the project node and in the details.
  const month = new Intl.DateTimeFormat('en-GB', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date());
  await expect(map.getByRole('link', { name: /^Project, Web/ })).toContainText(
    /of \$5\.00 this month, \$[\d.]+ left/,
  );
  await page.goto(`/t/${tenant}/map?node=project`);
  await expect(details).toContainText(`monthly limit used in ${month} (UTC)`);
  await page.goto(`/t/${tenant}/map?node=work`);
  await expect(details.getByRole('heading', { name: 'Spend this month' })).toBeVisible();

  // An employee who cannot run: no action, the real reason instead.
  await page.goto(`/t/${tenant}/map?node=agent:${blocked}`);
  await expect(heading).toHaveText('Max');
  await expect(details).toContainText(
    'Max cannot run: none of their models (ollama:gemma4:latest) is allowed by the execution policy.',
  );
  await expect(details.getByRole('button', { name: 'Give Max a task' })).toHaveCount(0);
  // The reason is said once, under "Status now".
  await expect(details.getByText(/Max cannot run/)).toHaveCount(1);
  // No runs yet: one plain sentence, no stats explanation or empty history.
  await expect(details).toContainText('Max has not run yet.');
  await expect(details.getByRole('region', { name: /^Run history/ })).toHaveCount(0);

  // Give Rae a task: created, made ready, run started; the map then selects the new task.
  await page.goto(`/t/${tenant}/map?node=agent:${agent}`);
  await expect(heading).toHaveText('Rae');
  await expect(details).toContainText('Rae has not run yet.');
  await expect(details.getByRole('heading', { name: /^Run history/ })).toHaveCount(0);
  await details.getByRole('button', { name: 'Give Rae a task' }).click();
  const sheet = page.getByRole('dialog', { name: 'Give Rae a task' });
  const title = `Name one export market ${run}`;
  await sheet.getByLabel('Title').fill(title);
  await sheet.getByLabel('Acceptance criteria').fill('Names one market');
  await sheet.getByRole('button', { name: 'Create and start' }).click();
  await expect(page).toHaveURL(/node=task:[0-9a-f-]{36}$/, { timeout: 30_000 });
  await expect(heading).toHaveText(title);
  const taskId = new URL(page.url()).searchParams.get('node')!.slice('task:'.length);
  const detail = await call<{ task: { state: string }; runs: { id: string; agentId: string }[] }>(
    'GET',
    `/v1/tasks/${taskId}`,
  );
  expect(detail.runs.map((r) => r.agentId)).toEqual([agent]);
  expect(['running', 'in_review', 'failed']).toContain(detail.task.state);

  // Rae's run history now lists that run, read across projects.
  await page.goto(`/t/${tenant}/map?node=agent:${agent}`);
  await expect(details.getByRole('heading', { name: /^Run history/ })).toContainText('1');
  const history = details.getByRole('region', { name: /^Run history/ });
  await expect(history.getByRole('link', { name: new RegExp(title) })).toHaveAttribute(
    'href',
    new RegExp(`node=run:${detail.runs[0]!.id}$`),
  );
  await expect(details).toContainText('Every run of Rae in 1 project of Acme.');

  const audit = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(
    audit.violations
      .filter((v) => v.impact === 'critical' || v.impact === 'serious')
      .map((v) => `${v.id}: ${v.help}`),
  ).toEqual([]);
});
