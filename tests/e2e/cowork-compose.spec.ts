import { apiOrigin as API, atApp } from './origins.js';
import { OIDC } from '../support/env.js';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

/**
 * Cowork slice 04 (ADR-0217): compose a governed plan. First use shows the setup remedy (an
 * objective to link), then the composer shows the project, its objective, the planner and the
 * planning bounds before "Draft plan"; the draft opens on its objective for review → apply, and
 * execution starts only through the separately authorized launch. Real Keycloak sign-in through
 * the BFF and a real local model (Ollama, qwen3:4b, the default policy's only route).
 *
 * The page owner mounts the composer at /t/{tenantId}/c/{companyId}/cowork.
 */
const run = Date.now().toString(36);
const shots = 'test-results/screens/cowork-compose';
const OLLAMA = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';

async function a11y(page: Page, where: string) {
  const r = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(
    r.violations
      .filter((v) => v.impact === 'critical' || v.impact === 'serious')
      .map((v) => `${where}: ${v.id} ${v.help}`),
  ).toEqual([]);
}

test('Cowork: first use, draft a plan from intent, review, apply, then launch separately', async ({
  page,
}) => {
  test.setTimeout(420_000);
  const ollamaUp = await fetch(`${OLLAMA}/api/version`).then(
    (r) => r.ok,
    () => false,
  );
  test.skip(!ollamaUp, `needs a local Ollama at ${OLLAMA} with qwen3:4b (not reachable here)`);

  await page.goto('/');
  await page.fill('#username', 'alice@alpha.test');
  await page.fill('#password', 'dev-only-Password1!');
  await page.click('#kc-login');
  await expect(page).toHaveURL(atApp);
  const more = page.getByText('Create another organization');
  if (await more.isVisible()) await more.click();
  await page.getByLabel('Organization name').fill(`Cowork ${run}`);
  await page.getByLabel('URL name').fill(`cowork-${run}`);
  await page.getByRole('button', { name: 'Create organization' }).click();
  await page.getByRole('button', { name: /^(Create the first company|New company)$/ }).click();
  await page.getByLabel('Company name').fill('Acme');
  await page.getByLabel('URL name').fill('acme');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect(page).toHaveURL(/\/c\/[0-9a-f-]{36}$/);
  const companyUrl = page.url();
  await page.getByRole('button', { name: /^(Create the first project|New project)$/ }).click();
  await page.getByLabel('Project name').fill('Commerce');
  await page.locator('#project-slug').fill('commerce');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page).toHaveURL(/\/p\/[0-9a-f-]{36}$/);
  const projectUrl = page.url();

  // An AI employee on the default policy (its only route is the local model).
  await page.goto(companyUrl);
  await page
    .getByRole('navigation', { name: 'Company sections' })
    .getByRole('link', { name: 'AI employees' })
    .click();
  await page.getByRole('button', { name: 'New AI employee' }).click();
  const form = page.getByRole('dialog', { name: 'New AI employee' });
  await form.getByLabel('Name', { exact: true }).fill('Ada');
  await form.getByLabel('URL name').fill('ada');
  await form.getByLabel('Role', { exact: true }).fill('Analyst');
  await form.getByLabel('Instructions').fill('Plan small, reviewable tasks.');
  await form.getByLabel('Read its task (read-only)').check();
  await form.getByRole('button', { name: 'Add AI employee' }).click();
  await expect(page.getByText('Added Ada.')).toBeVisible();

  // First use: the project serves no objective yet, so the composer shows the setup steps.
  await page.goto(`${companyUrl}/cowork`);
  await expect(page.getByText('Commerce is not linked to an objective yet.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'create an objective' })).toBeVisible();
  await page.screenshot({ path: `${shots}/setup-remedy.png`, fullPage: true });

  // Setup, each step its own confirmed action: create the objective, then link the project.
  await page.goto(companyUrl);
  await page.getByRole('button', { name: 'New objective' }).click();
  await page.getByLabel('Objective title').fill('Know our weekly orders');
  await page.getByRole('button', { name: 'Create objective' }).click();
  await expect(page).toHaveURL(/\/o\/[0-9a-f-]{36}$/);
  await page.goto(`${projectUrl}?tab=plan`);
  await page.getByRole('button', { name: 'Link an objective' }).click();
  const link = page.getByRole('dialog', { name: 'Objective' });
  await link.getByLabel('Objective').selectOption({ label: 'Know our weekly orders (proposed)' });
  await link.getByRole('button', { name: 'Save link' }).click();
  await expect(link).toBeHidden();

  // Compose: project, linked objective, planner and bounds are shown before "Draft plan".
  await page.goto(`${companyUrl}/cowork`);
  const composer = page.getByRole('form', { name: 'Plan new work' });
  await expect(composer.getByRole('link', { name: 'Know our weekly orders' })).toBeVisible();
  await expect(composer.getByLabel('AI employee who plans')).toHaveValue(/[0-9a-f-]{36}/);
  await expect(composer.getByText(/Can plan now, on the platform worker\./)).toBeVisible();
  const bounds = composer.getByRole('group', { name: 'Planning bounds' });
  await expect(bounds).toContainText('ollama:qwen3:4b');
  await expect(bounds).toContainText('Policy v0 (default) limits the run to');
  await expect(composer.getByLabel(/Model|folder/i)).toHaveCount(0);
  await a11y(page, 'cowork composer');
  for (const [w, h] of [
    [375, 812],
    [768, 1024],
    [1440, 900],
  ] as const) {
    await page.setViewportSize({ width: w, height: h });
    await page.screenshot({ path: `${shots}/composer-${w}.png`, fullPage: true });
  }

  // An empty prompt is refused in place; focus lands on the field to fix.
  await composer.getByRole('button', { name: 'Draft plan' }).click();
  await expect(composer.getByText('Describe the outcome.')).toBeVisible();
  await expect(composer.getByLabel('What do you want planned?')).toBeFocused();

  await composer
    .getByLabel('What do you want planned?')
    .fill('Summarize each week’s orders for the team in one short report.');
  await composer.getByRole('button', { name: 'Draft plan' }).click();
  await expect(page).toHaveURL(/\/o\/[0-9a-f-]{36}\?draft=[0-9a-f-]{36}$/);

  // Review → apply: drafting proposes tasks only; nothing runs. The objective page does not poll
  // while the planner works; it says so and offers "reload to see the result", which is what a
  // person does here.
  await expect(async () => {
    await page.reload();
    await expect(page.getByRole('button', { name: 'Apply plan' })).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 300_000, intervals: [3_000] });
  await page.getByRole('button', { name: 'Apply plan' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Create tasks' }).click();

  // A separately authorized launch is what can start work.
  await expect(page.getByRole('button', { name: 'Authorize execution' })).toBeVisible();
  await page.screenshot({ path: `${shots}/applied.png`, fullPage: true });
});

async function token(username: string) {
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

test('Cowork: an auditor sees the read-only state, not the composer', async ({ browser }) => {
  // Carol is an auditor of an organization Alice creates here, so the case never depends on
  // whatever other runs left in the database.
  const alice = await token('alice@alpha.test');
  const call = async (path: string, body: unknown, bearer = alice, tenant?: string) => {
    const res = await fetch(`${API}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
        ...(tenant ? { 'X-Tenant-Id': tenant } : {}),
      },
      body: JSON.stringify(body),
    });
    expect(res.ok, `${path} → ${res.status}`).toBe(true);
    const text = await res.text();
    return (text ? JSON.parse(text) : {}) as { id: string; code: string };
  };
  const tenant = (await call('/v1/tenants', { slug: `cowork-aud-${run}`, name: `Aud ${run}` })).id;
  const company = (
    await call(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' }, alice, tenant)
  ).id;
  const invite = await call(
    `/v1/tenants/${tenant}/invitations`,
    { role: 'auditor' },
    alice,
    tenant,
  );
  await call('/v1/invitations/redeem', { code: invite.code }, await token('carol@alpha.test'));

  const page = await browser.newPage();
  await page.goto('/');
  await page.fill('#username', 'carol@alpha.test');
  await page.fill('#password', OIDC.password);
  await page.click('#kc-login');
  await expect(page).toHaveURL(atApp);
  await page.goto(`/t/${tenant}/c/${company}/cowork`);
  await expect(page.getByText(/Read-only: you can follow this company’s work/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Draft plan' })).toHaveCount(0);
  await page.close();
});
