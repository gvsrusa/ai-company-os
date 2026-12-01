import { atApp, appOrigin } from './origins.js';
import { expect, type Browser, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { privatePool, test } from './private-worker.js';

/**
 * M4 browser journey (exit gate: "reviewed design implemented in real code with reproducible PR
 * evidence"): GitHub connection and verified repository; two design concepts rendered with
 * accessibility checks; self-approval refused; a second person, invited through the product,
 * holding the creative director role approves; an AI employee with a real local model works a coding task linked to the approved
 * design in the sandbox; the task's evidence shows the run and any pull request it opened.
 * Needs GITHUB_TOKEN (in the API/worker environment), AICOS_DEMO_REPO, Docker and Ollama.
 */
const OLLAMA = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
const DEMO = process.env.AICOS_DEMO_REPO;
const TOKEN = process.env.GITHUB_TOKEN;
const CODER_MODEL = process.env.AICOS_E2E_CODER_MODEL ?? 'qwen3:30b-a3b';
const run = Date.now().toString(36);
// Screenshots are test output (gitignored), refreshed on every run.
const shots = 'test-results/screens/m4';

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

async function login(browser: Browser, user: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('/');
  await page.fill('#username', user);
  await page.fill('#password', 'dev-only-Password1!');
  await page.click('#kc-login');
  await expect(page).toHaveURL(atApp);
  return { context, page };
}

const concept = (name: string, accent: string) =>
  `<!doctype html><html lang="en"><head><title>${name}</title><style>body{font-family:system-ui,sans-serif;margin:0;color:#14202c;background:#fff}header{background:${accent};color:#fff;padding:1.5rem 2rem}main{padding:2rem;max-width:60rem}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #cfd6de;padding:.5rem;text-align:left}</style></head><body><header><h1>Order insights</h1></header><main><h2>${name}</h2><table><thead><tr><th scope="col">Week</th><th scope="col">Orders</th><th scope="col">Revenue</th></tr></thead><tbody><tr><td>45</td><td>1,204</td><td>$48,210</td></tr><tr><td>46</td><td>1,311</td><td>$51,077</td></tr></tbody></table></main></body></html>`;

async function registerRepository(page: Page, companyUrl: string, demo: string) {
  const [owner] = demo.split('/');
  // Integration: connection by secret reference, verified against GitHub.
  await page.goto(companyUrl);
  if ((await page.locator('details.rail-more[open]').count()) === 0)
    await page.getByText('More sections').click();
  await page
    .getByRole('navigation', { name: 'Company sections' })
    .getByRole('link', { name: 'Integrations' })
    .click();
  await page.getByRole('button', { name: 'New GitHub connection' }).click();
  await page
    .getByRole('dialog', { name: 'New GitHub connection' })
    .getByRole('button', { name: 'Add connection' })
    .click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: 'Verify with GitHub' }).click();
  await expect(page.getByText(`Verified: signed in to GitHub as ${owner}.`)).toBeVisible({
    timeout: 30_000,
  });
  await page.reload();
  await expect(page.getByText(owner!, { exact: true })).toBeVisible();
  await a11y(page, 'integrations');

  // Portfolio: application owned by Commerce with the real repository, verified.
  if ((await page.locator('details.rail-more[open]').count()) === 0)
    await page.getByText('More sections').click();
  await page
    .getByRole('navigation', { name: 'Company sections' })
    .getByRole('link', { name: 'Portfolio' })
    .click();
  await page.getByRole('button', { name: 'New product' }).click();
  const prod = page.getByRole('dialog', { name: 'New product' });
  await prod.getByLabel('Product name').fill('Commerce');
  await prod.getByLabel('URL name').fill('commerce');
  await prod.getByRole('button', { name: 'Add product' }).click();
  await expect(prod).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Products' })).toContainText('Commerce');
  await page.getByRole('button', { name: 'Register an application' }).click();
  const reg = page.getByRole('dialog', { name: 'Register an application' });
  await reg.getByLabel('Application name').fill('Orders service');
  await reg.getByLabel('URL name').fill('orders');
  await reg.getByRole('button', { name: 'Register application' }).click();
  await expect(page).toHaveURL(/\/a\/[0-9a-f-]{36}$/);
  // Repositories have their own tab; registering and verifying are dialogs.
  await page.goto(`${page.url()}?tab=repositories`);
  await page.getByRole('button', { name: 'Register repository' }).click();
  const repoForm = page.getByRole('dialog', { name: 'Register repository' });
  await repoForm.getByLabel('GitHub repository URL').fill(`https://github.com/${demo}`);
  await repoForm.getByRole('button', { name: 'Register repository' }).click();
  await expect(repoForm).toHaveCount(0);
  await page.getByRole('button', { name: /^Verify on GitHub/ }).click();
  await page
    .getByRole('dialog', { name: 'Verify on GitHub' })
    .getByRole('button', { name: 'Verify on GitHub' })
    .click();
  await expect(page.getByText('Verified against the source')).toBeVisible({ timeout: 30_000 });
}

async function approveDesign(browser: Browser, label: string, demo?: string) {
  const { context: aliceCtx, page } = await login(browser, 'alice@alpha.test');
  const more = page.getByText('Create another organization');
  if (await more.isVisible()) await more.click();
  await page.getByLabel('Organization name').fill(`${label} ${run}`);
  await page.getByLabel('URL name').fill(`${label.toLowerCase()}-${run}`);
  await page.getByRole('button', { name: 'Create organization' }).click();
  await expect(page).toHaveURL(/\/t\/[0-9a-f-]{36}$/);
  const tenantUrl = page.url();

  // Invite Carol as a member through the product.
  // The form is a dialog; the link is shown once, in a read-only field, while it stays open.
  await page.getByRole('button', { name: 'Invite a person' }).click();
  const invite = page.getByRole('dialog', { name: 'Invite a person' });
  await invite.getByLabel('Note for yourself').fill('Carol, design reviewer');
  await invite.getByRole('button', { name: 'Create invitation link' }).click();
  await expect(invite.getByLabel('Invitation link')).toHaveValue(/\/join\?code=/);
  const link = await invite.getByLabel('Invitation link').inputValue();
  const invitation = new URL(link);
  expect(invitation.origin).toBe(appOrigin);
  expect(invitation.pathname).toBe('/join');
  expect(invitation.searchParams.get('code')).toMatch(/^[A-Za-z0-9_-]+$/);

  // DES-002: Alice designs (product designer); Carol will approve as creative director.
  const setRoles = async (who: string, role: 'Product designer' | 'Creative director') => {
    await page.goto(tenantUrl);
    await page.getByRole('button', { name: 'Change design roles' }).click();
    const roles = page.getByRole('dialog', { name: 'Change design roles' });
    await roles.getByLabel('Person').selectOption({ label: who });
    await roles.getByLabel(role).check();
    await roles.getByRole('button', { name: 'Save design roles' }).click();
    // The dialog closes on success; the message is a toast.
    await expect(page.getByText(`${who} now holds: ${role.toLowerCase()}`)).toBeVisible();
    await expect(roles).toHaveCount(0);
  };
  await setRoles('Alice Alpha', 'Product designer');

  // The company form opens in a dialog (docs/design/enterprise-ui.md).
  await page.getByRole('button', { name: /^(Create the first company|New company)$/ }).click();
  await page.getByLabel('Company name').fill('Acme');
  await page.getByLabel('URL name', { exact: true }).fill('acme');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect(page).toHaveURL(/\/c\/[0-9a-f-]{36}$/);
  const companyUrl = page.url();
  // The project form opens in a dialog (docs/design/enterprise-ui.md).
  await page.getByRole('button', { name: /^(Create the first project|New project)$/ }).click();
  await page.getByLabel('Project name').fill('Commerce');
  await page.locator('#project-slug').fill('commerce');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page).toHaveURL(/\/p\/[0-9a-f-]{36}$/);
  const projectUrl = page.url();

  if (demo) await registerRepository(page, companyUrl, demo);

  // Design: brief and two rendered concepts; self-approval refused.
  await page.goto(projectUrl);
  // Design briefs live on the "Design" tab; the form is a drawer.
  await page
    .getByRole('navigation', { name: 'Project sections' })
    .getByRole('link', { name: /^Design/ })
    .click();
  await expect(page).toHaveURL(/\?tab=design$/);
  await page.getByRole('button', { name: 'New design brief' }).click();
  await page.getByLabel('Brief title').fill('Order insights page');
  await page.getByLabel('Problem').fill('Analysts cannot see weekly order trends.');
  await page.getByLabel('Who it is for').fill('Analysts');
  await page.getByLabel('User journeys').fill('Open insights\nCompare two weeks');
  await page
    .getByLabel('Design acceptance criteria')
    .fill('Shows weekly totals\nReadable at 390px');
  await page.getByRole('button', { name: 'Create brief' }).click();
  await expect(page).toHaveURL(/\/design\/[0-9a-f-]{36}$/);
  const briefUrl = page.url();
  for (const [name, accent] of [
    ['Ledger', '#0b5f5a'],
    ['Workbench', '#2b3a8f'],
  ] as const) {
    await page.getByRole('button', { name: 'Submit a concept' }).click();
    const s = page.getByRole('dialog', { name: 'Submit a concept' });
    await s.getByLabel('Concept name').fill(name);
    await s.getByLabel('Rationale').fill(`${name}: a distinct layout direction.`);
    await s.getByLabel('Prototype (HTML with inline CSS)').fill(concept(name, accent));
    await s.getByRole('button', { name: 'Submit and render' }).click();
    // The drawer closes on success; the message is a toast.
    await expect(page.getByText(/with no blocking accessibility findings/)).toBeVisible({
      timeout: 60_000,
    });
    await expect(s).toHaveCount(0);
    await page.reload();
  }
  // Rendered concepts are on the Concepts tab; the review form stays at the top of every tab.
  await page.goto(`${briefUrl}?tab=concepts`);
  await expect(
    page.getByRole('img', { name: 'Workbench rendered at 390 pixels wide' }),
  ).toBeVisible();
  const rev = page.getByRole('region', { name: 'Review' });
  await rev.getByLabel('Concept').selectOption({ label: 'Workbench' });
  await rev.getByLabel('Notes').fill('Looks right.');
  await page.getByRole('button', { name: 'Record review' }).click();
  await expect(rev.getByRole('alert')).toContainText('cannot approve a concept you authored');
  await a11y(page, 'design brief');
  await page.screenshot({ path: `${shots}/design-desktop.png`, fullPage: true });

  // Carol joins with the invitation and approves.
  const { context: carolCtx, page: carol } = await login(browser, 'carol@alpha.test');
  await carol.goto(link);
  await carol.getByRole('button', { name: 'Join organization' }).click();
  await expect(carol).toHaveURL(`${tenantUrl}?joined`);
  await expect(carol.getByRole('status').filter({ hasText: /^You joined / })).toBeVisible();
  await setRoles('Carol Alpha', 'Creative director');
  await carol.goto(briefUrl);
  const crev = carol.getByRole('region', { name: 'Review' });
  await crev.getByLabel('Concept').selectOption({ label: 'Workbench' });
  await crev.getByLabel('Notes').fill('Clear hierarchy; passes checks at both widths.');
  await carol.getByRole('button', { name: 'Record review' }).click();
  await expect(carol.getByText('Approved design: Workbench')).toBeVisible();
  await carolCtx.close();
  return { aliceCtx, page, companyUrl, projectUrl };
}

test('M4: two rendered concepts and approval by an invited creative director', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const { aliceCtx } = await approveDesign(browser, 'Design');
  await aliceCtx.close();
});

const privateMode = process.env.AICOS_E2E_PRIVATE_WORKER;
const executors = privateMode === 'both' ? [false, true] : [privateMode === 'true'];
for (const isPrivate of executors) {
  test(`M4: design approved by a second person, then a sandboxed coding run (${isPrivate ? 'private' : 'hosted'})`, ({
    browser,
    startPrivateWorker,
  }) => codingRun(browser, startPrivateWorker, isPrivate));
}

async function codingRun(
  browser: Browser,
  startPrivateWorker: (page: Page, companyUrl: string) => Promise<void>,
  isPrivate: boolean,
) {
  test.setTimeout(1_200_000);
  const ollamaUp = await fetch(`${OLLAMA}/api/version`).then(
    (r) => r.ok,
    () => false,
  );
  test.skip(!ollamaUp || !DEMO || !TOKEN, 'needs Ollama, GITHUB_TOKEN and AICOS_DEMO_REPO');

  const { aliceCtx, page, companyUrl, projectUrl } = await approveDesign(
    browser,
    isPrivate ? 'PrivateEngineering' : 'Engineering',
    DEMO,
  );
  if (isPrivate) await startPrivateWorker(page, companyUrl);

  // Policy and an AI employee with sandboxed coding tools on a real local model.
  await page.goto(companyUrl);
  await page
    .getByRole('navigation', { name: 'Company sections' })
    .getByRole('link', { name: 'AI employees' })
    .click();
  const sections = page.getByRole('navigation', { name: 'AI employee sections' });
  await sections.getByRole('link', { name: 'Execution policy' }).click();
  await expect(page).toHaveURL(/tab=policy/);
  await page.getByRole('button', { name: 'Change policy' }).click();
  const pol = page.getByRole('dialog', { name: 'Change execution policy' });
  for (const l of [
    'List repository files (sandboxed copy)',
    'Read repository files (sandboxed copy)',
    'Edit repository files (sandboxed copy, published as a pull request)',
    'Run tests in the isolated sandbox',
  ])
    await pol.getByLabel(l).check();
  await pol.getByLabel('Allowed models').fill(`ollama:qwen3:4b ollama:${CODER_MODEL}`);
  await pol.getByLabel('Model steps per run').fill('14');
  await pol.getByLabel('Tool calls per run').fill('24');
  await pol.getByLabel('Tokens per run').fill('400000');
  await pol.getByLabel('Seconds per run').fill('900');
  await pol.getByRole('button', { name: 'Save policy' }).click();
  await expect(page.getByText(/Policy saved/)).toBeVisible();
  await expect(pol).toHaveCount(0);
  await sections.getByRole('link', { name: /Employees/ }).click();
  await expect(page).toHaveURL(/\/agents$/);
  await page.reload();
  await page.getByRole('button', { name: 'New AI employee' }).click();
  const ag = page.getByRole('dialog', { name: 'New AI employee' });
  await ag.getByLabel('Name', { exact: true }).fill('Devi');
  await ag.getByLabel('URL name').fill('devi');
  await ag.getByLabel('Role', { exact: true }).fill('Software engineer');
  await ag
    .getByLabel('Instructions')
    .fill(
      'You change code in the repository working copy. First list and read the relevant files. Then write complete files with workspace_write, add or update tests under test/, and call run_tests. When tests pass, reply with a short summary. Keep changes minimal.',
    );
  for (const l of [
    'Read its task (read-only)',
    'List repository files (sandboxed copy)',
    'Read repository files (sandboxed copy)',
    'Edit repository files (sandboxed copy, published as a pull request)',
    'Run tests in the isolated sandbox',
  ])
    await ag.getByLabel(l).check();
  await ag.getByLabel('Model').selectOption(`ollama:${CODER_MODEL}`);
  if (isPrivate) {
    const pool = ag.getByLabel('Runs on');
    const option = pool.getByRole('option', { name: new RegExp(`^${privatePool}: online`) });
    await expect(option).toHaveCount(1);
    await pool.selectOption(await option.getAttribute('value').then((id) => id ?? ''));
  }
  await ag.getByRole('button', { name: 'Add AI employee' }).click();
  await expect(page.getByText('Added Devi.')).toBeVisible();
  await expect(ag).toHaveCount(0);

  // Coding task linked to the repository and the approved design.
  await page.goto(projectUrl);
  // The task form is a drawer; in a project without tasks its button reads "Create the first task".
  await page.getByRole('button', { name: /^(New task|Create the first task)$/ }).click();
  const nt = page.getByRole('dialog', { name: /^(New task|Create the first task)$/ });
  await nt
    .getByLabel('Title', { exact: true })
    .fill('Add formatCents(cents) helper to src/money.js');
  await nt
    .getByRole('textbox', { name: 'Description' })
    .fill(
      'Create src/money.js exporting formatCents(cents) that returns a dollar string like "$12.34" for 1234, and add test/money.test.js using node:test.',
    );
  await nt
    .getByLabel('Acceptance criteria')
    .fill('formatCents(1234) returns "$12.34"\nTests pass with node --test');
  await nt.getByLabel('Repository to change').selectOption({ index: 1 });
  await nt.getByLabel('Design brief').selectOption({ label: 'Order insights page' });
  await nt.getByRole('button', { name: 'Create task' }).click();
  await expect(page).toHaveURL(/\/task\/[0-9a-f-]{36}$/);
  const taskUrl = page.url();
  // State changes are buttons, each opening a dialog that asks for the reason.
  await page.getByRole('button', { name: 'Mark ready' }).click();
  const ready = page.getByRole('dialog', { name: 'Mark ready' });
  await ready.getByLabel('Reason').fill('Scope agreed');
  await ready.getByRole('button', { name: 'Mark ready' }).click();
  await expect(page.getByText('The task is ready for work.')).toBeVisible();
  await expect(
    page.locator('main p').filter({ hasText: 'Created by' }).getByText('Ready', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Start a run' }).click();
  await page
    .getByRole('dialog', { name: 'Start a run' })
    .getByRole('button', { name: 'Start run' })
    .click();
  await expect(page).toHaveURL(/\/run\/[0-9a-f-]{36}$/);
  await expect(page.getByText('Prepared the working copy')).toBeVisible({ timeout: 120_000 });
  await expect(
    page.getByText(/Outcome: (completed unverified|failed|budget exhausted)/),
  ).toBeVisible({ timeout: 900_000 });
  await a11y(page, 'coding run');
  await page.screenshot({ path: `${shots}/coding-run-desktop.png`, fullPage: true });
  const output =
    (await page.getByRole('region', { name: 'What happened' }).innerText()) +
    (await page.locator('main').innerText());

  // Evidence: whatever happened is shown from sources, with the approved design linked.
  await page.goto(`${taskUrl}?tab=evidence`);
  const ev = page.getByRole('region', { name: 'Evidence', exact: true });
  await expect(ev).toContainText(`Order insights page, approved concept "Workbench"`);
  await expect(ev).toContainText(`${DEMO} (verified)`);
  if (/Opened a pull request/.test(output)) {
    await expect(ev.getByRole('link', { name: /Pull request #\d+/ })).toBeVisible();
    await expect(ev).toContainText('provider test');
    const refresh = ev.locator('form', {
      has: page.getByRole('button', { name: /^(Refresh from GitHub|Reading GitHub…)$/ }),
    });
    await refresh.getByRole('button', { name: 'Refresh from GitHub' }).click();
    // This action reads the PR, its check runs and the PR head again before returning.
    await expect(refresh.getByRole('status')).toContainText('Read from GitHub', {
      timeout: 90_000,
    });
  } else if (process.env.AICOS_E2E_REQUIRE_PULL_REQUEST === 'true') {
    expect(output).toContain('Opened a pull request');
  } else {
    test.info().annotations.push({
      type: 'outcome',
      description:
        'The model did not produce file changes in this run; no pull request was opened (recorded honestly).',
    });
  }
  await a11y(page, 'task evidence');
  await page.screenshot({ path: `${shots}/task-evidence-desktop.png`, fullPage: true });
  await aliceCtx.close();
}
