import { atApp } from './origins.js';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

/** M3 browser journey with the real worker and a real local model (Ollama, qwen3:4b). */
const run = Date.now().toString(36);
// Screenshots are test output (gitignored), refreshed on every run.
const shots = 'test-results/screens/m3';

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

const OLLAMA = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';

test('M3: an AI employee runs a bounded task with a real model; a person accepts it', async ({
  page,
}) => {
  test.setTimeout(300_000);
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
  await page.getByLabel('Organization name').fill(`Runtime ${run}`);
  await page.getByLabel('URL name').fill(`runtime-${run}`);
  await page.getByRole('button', { name: 'Create organization' }).click();
  // The company form opens in a dialog (docs/design/enterprise-ui.md).
  await page.getByRole('button', { name: /^(Create the first company|New company)$/ }).click();
  await page.getByLabel('Company name').fill('Acme');
  await page.getByLabel('URL name').fill('acme');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect(page).toHaveURL(/\/c\/[0-9a-f-]{36}$/);
  const companyUrl = page.url();
  // The project form opens in a dialog (docs/design/enterprise-ui.md).
  await page.getByRole('button', { name: /^(Create the first project|New project)$/ }).click();
  await page.getByLabel('Project name').fill('Analytics');
  await page.locator('#project-slug').fill('analytics');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page).toHaveURL(/\/p\/[0-9a-f-]{36}$/);
  const projectUrl = page.url();

  // AI employee with read-only tools on the default (local-model-only) policy.
  await page.goto(companyUrl);
  await page
    .getByRole('navigation', { name: 'Company sections' })
    .getByRole('link', { name: 'AI employees' })
    .click();
  // The execution policy has its own tab (docs/design/enterprise-ui.md).
  const sections = page.getByRole('navigation', { name: 'AI employee sections' });
  await sections.getByRole('link', { name: 'Execution policy' }).click();
  await expect(
    page.getByText('No policy saved yet; these conservative defaults apply.'),
  ).toBeVisible();
  await sections.getByRole('link', { name: /Employees/ }).click();
  // The form is a drawer behind the header button; it closes on success (message as a toast).
  await page.getByRole('button', { name: 'New AI employee' }).click();
  const form = page.getByRole('dialog', { name: 'New AI employee' });
  await form.getByLabel('Name', { exact: true }).fill('Rae');
  await form.getByLabel('URL name').fill('rae');
  await form.getByLabel('Role', { exact: true }).fill('Analyst');
  await form
    .getByLabel('Instructions')
    .fill('Answer in one short sentence. Do not use tools unless needed.');
  await form.getByLabel('Read its task (read-only)').check();
  await form.getByRole('button', { name: 'Add AI employee' }).click();
  await expect(page.getByText('Added Rae.')).toBeVisible();
  await expect(form).toHaveCount(0);
  // The pointer still rests where the drawer's submit was, over the toast, which pauses it.
  await page.mouse.move(0, 0);
  await expect(page.getByText('Added Rae.')).toHaveCount(0); // toast gone before the scan
  await a11y(page, 'agents');
  await page.screenshot({ path: `${shots}/agents-desktop.png`, fullPage: true });

  // Task → ready → run.
  await page.goto(projectUrl);
  // The task form is a drawer; in a project without tasks its button reads "Create the first task".
  await page.getByRole('button', { name: /^(New task|Create the first task)$/ }).click();
  const nt = page.getByRole('dialog', { name: /^(New task|Create the first task)$/ });
  await nt
    .getByLabel('Title', { exact: true })
    .fill('Name the primary colour of a clear daytime sky');
  await nt.getByLabel('Acceptance criteria').fill('Names one colour');
  await nt.getByRole('button', { name: 'Create task' }).click();
  await expect(page).toHaveURL(/\/task\/[0-9a-f-]{36}$/);
  const taskUrl = page.url();
  // The hint sits with the (empty) list of runs on the Runs tab.
  await page.goto(`${taskUrl}?tab=runs`);
  await expect(page.getByText('Mark the task ready before an agent can work on it.')).toBeVisible();
  await page.goto(taskUrl);
  const head = page.locator('main p').filter({ hasText: 'Created by' });
  // State changes are buttons, each opening a dialog that asks for the reason.
  await page.getByRole('button', { name: 'Mark ready' }).click();
  const ready = page.getByRole('dialog', { name: 'Mark ready' });
  await ready.getByLabel('Reason').fill('Scope agreed');
  await ready.getByRole('button', { name: 'Mark ready' }).click();
  await expect(page.getByText('The task is ready for work.')).toBeVisible();
  await expect(head.getByText('Ready', { exact: true })).toBeVisible();
  await expect(page.getByText('The task is ready for work.')).toHaveCount(0); // toast gone
  await a11y(page, 'task (ready)');
  await page.getByRole('button', { name: 'Start a run' }).click();
  await page
    .getByRole('dialog', { name: 'Start a run' })
    .getByRole('button', { name: 'Start run' })
    .click();
  await expect(page).toHaveURL(/\/run\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Run by Rae');
  await expect(page.getByText(/Outcome: completed unverified/)).toBeVisible({ timeout: 240_000 });
  await expect(page.getByRole('heading', { name: 'Agent output (unverified)' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'What happened' })).toContainText('Model answered');
  await expect(page.getByRole('region', { name: 'Configuration' })).toContainText('ollama-chat@1');
  await a11y(page, 'run inspector');
  await page.screenshot({ path: `${shots}/run-desktop.png`, fullPage: true });

  // Human review.
  await page.goto(taskUrl);
  await expect(page.getByText(/It stays unverified until a person checks it/)).toBeVisible();
  await page.getByRole('button', { name: 'Accept work' }).click();
  const accept = page.getByRole('dialog', { name: 'Accept work' });
  // The reason is recorded on the acceptance receipt (ADR-0073); this task has no evidence or
  // pull request, so the dialog's defaults (no evidence cited, no pull request) stand.
  await accept
    .getByLabel('Why it meets the criteria')
    .fill('Checked the output; it names a colour.');
  await accept.getByRole('button', { name: 'Accept work' }).click();
  await expect(page.getByText('The work is accepted.')).toBeVisible();
  await expect(
    page.locator('main p').filter({ hasText: 'Created by' }).getByText('Accepted', { exact: true }),
  ).toBeVisible();
  await page.goto(`${taskUrl}?tab=history`);
  await expect(page.getByRole('region', { name: 'History' })).toContainText(
    'In review to accepted by a person',
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${shots}/task-accepted-narrow.png`, fullPage: true });
});
