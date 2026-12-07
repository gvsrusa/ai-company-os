import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { apiOrigin as API, atApp } from './origins.js';
import { OIDC } from '../support/env.js';

/**
 * Cowork 02 — Team (docs/design/cowork/DECISIONS.md §4, Direction B "Team desk"). Real stack:
 * Keycloak sign-in through the UI and BFF, the API and whatever worker the stack runs; the data
 * is created through the API as Alice. Opens Team, selects an employee, inspects a real
 * assignment, returns and lets the page refresh without losing selection or focus. "Plan with"
 * carries only the employee id to the Cowork composer (slice 04 checks it again).
 */
const run = Date.now().toString(36);

async function token(username = 'alice@alpha.test') {
  const res = await fetch(OIDC.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: OIDC.testClientId,
      username,
      password: OIDC.password,
      scope: 'openid',
    }),
  });
  expect(res.ok).toBe(true);
  return ((await res.json()) as { access_token: string }).access_token;
}

test('Team lists the real roster, opens an assignment and keeps selection and focus', async ({
  page,
}) => {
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
  tenant = (await call('POST', '/v1/tenants', { slug: `team-${run}`, name: `Team ${run}` })).id;
  const company = (
    await call('POST', `/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;
  const project = (
    await call('POST', `/v1/companies/${company}/projects`, { slug: 'web', name: 'Web' })
  ).id;
  const hire = async (slug: string, name: string, modelRoutes: string[]) =>
    (
      await call('POST', `/v1/companies/${company}/agents`, {
        slug,
        name,
        roleTitle: 'Analyst',
        instructions: 'Answer in one short sentence.',
        allowedTools: [],
        modelRoutes,
      })
    ).id;
  // The default execution policy allows ollama:qwen3:4b only.
  const ada = await hire('ada', 'Ada', ['ollama:qwen3:4b']);
  await hire('rex', 'Rex', ['openai-compatible:none:m']);
  const task = await call('POST', `/v1/projects/${project}/tasks`, {
    title: 'Rank three export markets',
  });
  await call(
    'POST',
    `/v1/tasks/${task.id}/transitions`,
    { to: 'ready', reason: 'From the Team test' },
    { 'If-Match': `"${task.version}"` },
  );
  const started = await call('POST', `/v1/tasks/${task.id}/runs`, { agentId: ada });

  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);
  await page.setViewportSize({ width: 1440, height: 900 });

  // Team: everyone grouped by what is true now; Rex cannot run, with the reason.
  await page.goto(`/t/${tenant}/c/${company}/cowork/team`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Team');
  const roster = page.locator('.inbox');
  await expect(roster.getByRole('link', { name: 'Ada' })).toBeVisible();
  await expect(roster.locator('.list-group', { hasText: "Can't start work" })).toContainText('Rex');
  await expect(roster).toContainText('model not allowed');
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  // Select Ada: the URL carries her id, focus moves to her record, the three facts show.
  await roster.getByRole('link', { name: 'Ada' }).click();
  await expect(page).toHaveURL(new RegExp(`agent=${ada}`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Ada');
  await expect(page.locator('#employee')).toBeFocused();
  const facts = page.getByRole('group', { name: 'What is true of Ada now' });
  for (const label of ['Working now', 'Waiting for a person', 'Eligible to start'])
    await expect(facts).toContainText(label);
  await expect(page.getByRole('navigation', { name: /AI employees of Acme/ })).toBeVisible();
  const plan = page.getByRole('link', { name: 'Plan with Ada' });
  await expect(plan).toHaveAttribute('href', `/t/${tenant}/c/${company}/cowork?planner=${ada}`);

  // Inspect the real assignment from the run history, then come back.
  const history = page.getByRole('region', { name: 'Run history' });
  const assignment = history.getByRole('link', { name: 'Rank three export markets' });
  await expect(assignment).toHaveAttribute('href', `/t/${tenant}/run/${started.id}`);
  await assignment.click();
  await expect(page).toHaveURL(new RegExp(`/run/${started.id}`));
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`agent=${ada}`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Ada');

  // A refresh (the page re-reads every 5 s while a run is live) keeps selection and focus.
  const back = history.getByRole('link', { name: 'Rank three export markets' });
  await back.focus();
  await page.waitForTimeout(6_000);
  await expect(page).toHaveURL(new RegExp(`agent=${ada}`));
  await expect(back).toBeFocused();

  // Phone: the record alone, the breadcrumb leads back to the team; no sideways scroll.
  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  }
  await page.setViewportSize({ width: 375, height: 812 });
  await page
    .getByRole('navigation', { name: 'Breadcrumb' })
    .getByRole('link', { name: 'Team' })
    .click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Team');
});

test('an auditor reads Team but is not offered planning', async ({ page }) => {
  // Carol is an auditor of a tenant Alice creates here.
  const bearer = await token();
  const res = await fetch(`${API}/v1/tenants`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify({ slug: `team-aud-${run}`, name: `Team aud ${run}` }),
  });
  const tenant = ((await res.json()) as { id: string }).id;
  const post = async (path: string, body: unknown) =>
    (await (
      await fetch(`${API}${path}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bearer}`,
          'X-Tenant-Id': tenant,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })
    ).json()) as { id: string; code: string };
  const company = (await post(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' }))
    .id;
  const ada = (
    await post(`/v1/companies/${company}/agents`, {
      slug: 'ada',
      name: 'Ada',
      roleTitle: 'Analyst',
      instructions: 'Answer in one short sentence.',
      allowedTools: [],
      modelRoutes: ['ollama:qwen3:4b'],
    })
  ).id;
  const invite = await post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' });
  const carol = await token('carol@alpha.test');
  await fetch(`${API}/v1/invitations/redeem`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${carol}`, 'content-type': 'application/json' },
    body: JSON.stringify({ code: invite.code }),
  });

  await page.goto('/');
  await page.locator('#username').fill('carol@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page).toHaveURL(atApp);
  await page.goto(`/t/${tenant}/c/${company}/cowork/team?agent=${ada}#employee`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Ada');
  await expect(page.getByText('Read-only: owners, admins and members plan work.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Plan with Ada' })).toHaveCount(0);
});
