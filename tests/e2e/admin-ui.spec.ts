import { atApp, apiOrigin as API } from './origins.js';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { OIDC, pgUrl } from '../support/env.js';

/**
 * Completion phase 2, task 6: the administration pages for features that were API-only. Every
 * page and section passes axe (no serious or critical WCAG 2.2 AA violation), reflows at 320 px,
 * and takes at least one real write through the browser; primary actions are reached with the
 * keyboard. Data is arranged through the public API with real Keycloak tokens (test-only
 * direct-grant client). The database supplies prior worker evidence and a dead-lettered delivery. The retry and
 * pull-request impact check both go through the UI.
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
type Json = Record<string, unknown> & { id: string; version: number };
const caller =
  (tok: string, tenant?: string) =>
  async (path: string, body?: unknown, opts: { method?: string; ifMatch?: number } = {}) => {
    const r = await fetch(`${API}${path}`, {
      method: opts.method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        authorization: `Bearer ${tok}`,
        'content-type': 'application/json',
        ...(tenant ? { 'x-tenant-id': tenant } : {}),
        ...(opts.ifMatch !== undefined ? { 'if-match': `"${opts.ifMatch}"` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await r.json()) as Json;
    if (r.status >= 300) throw new Error(`${path} → ${r.status} ${JSON.stringify(json)}`);
    return json;
  };

async function login(browser: Browser, user: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('/');
  await page.fill('#username', user);
  await page.fill('#password', OIDC.password);
  await page.click('#kc-login');
  await expect(page).toHaveURL(atApp);
  return { context, page };
}

async function a11y(page: Page, where: string) {
  // A toast fading in or out has semi-transparent text; scan once every toast is fully shown
  // or gone, so the contrast check reads settled colours.
  await page.waitForFunction(() =>
    [...document.querySelectorAll('[data-sonner-toast]')].every(
      (t) => getComputedStyle(t).opacity === '1',
    ),
  );
  // Likewise a dialog or drawer that is still fading in: wait for its opening transition.
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every(
        (x) => x.playState !== 'running' || x.effect?.getComputedTiming().iterations === Infinity,
      ),
  );
  const r = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(
    r.violations
      .filter((v) => v.impact === 'critical' || v.impact === 'serious')
      .map(
        (v) =>
          `${where}: ${v.id} (${v.nodes.length}) ${v.help} [${v.nodes.map((n) => n.target.join(' ')).join(', ')}]`,
      ),
  ).toEqual([]);
  expect(await page.title(), `${where}: page title`).toMatch(/^.+ · AI Company OS$/);
}

/**
 * Tab (keyboard only) until the named control has focus; fails if it is never reached. `within`
 * continues from where focus is (inside a dialog that was just opened with the keyboard) instead
 * of starting from the top of the page, and accepts the control that already has focus.
 */
async function reach(page: Page, name: string | RegExp, max = 400, within = false) {
  const focused = () =>
    page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return '';
      const id = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
      return (el.getAttribute('aria-label') ?? id?.textContent ?? el.textContent ?? '').trim();
    });
  const hit = (f: string) => (typeof name === 'string' ? f === name : name.test(f));
  const settled = () =>
    page.waitForFunction(() => {
      // Focus is in flight while a dialog opens and while its focus trap wraps round.
      const el = document.activeElement;
      const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]');
      return !el?.hasAttribute('data-base-ui-focus-guard') && (!dialog || dialog.contains(el));
    });
  if (within) {
    await settled();
    if (hit(await focused())) return;
  } else await page.locator('body').focus();
  for (let i = 0; i < max; i++) {
    await page.keyboard.press('Tab');
    if (within) await settled();
    if (hit(await focused())) return;
  }
  throw new Error(`"${String(name)}" not reached by keyboard`);
}
/** Keyboard only: reach a button on the page, open its dialog with Enter, reach a control in it. */
async function reachInDialog(page: Page, opener: string | RegExp, name: string | RegExp) {
  await reach(page, opener);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await reach(page, name, 60, true);
}

/** No horizontal page scrolling at 320 px (WCAG 1.4.10); tables scroll in their own box. */
async function reflows(page: Page, where: string) {
  await page.setViewportSize({ width: 320, height: 800 });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, `${where}: reflow at 320 px`).toBeLessThanOrEqual(0);
  await page.setViewportSize({ width: 1280, height: 720 });
}

const status = (scope: Locator) => scope.getByRole('status').first();
const alert = (scope: Locator) => scope.getByRole('alert').first();

test('admin pages: worker pools, secrets, blueprints, policies, agents, endpoints, knowledge, events, signals, tracker, asset graph, requirement links', async ({
  browser,
}) => {
  test.setTimeout(300_000);
  // ---- Arrange through the API.
  const alice = await token('alice@alpha.test');
  const tenant = (
    await caller(alice)('/v1/tenants', { slug: `admin-${run}`, name: `Admin ${run}` })
  ).id;
  const a = caller(alice, tenant);
  const company = (
    await caller(alice)(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;
  const beta = (
    await caller(alice)(`/v1/tenants/${tenant}/companies`, { slug: 'beta', name: 'Beta' })
  ).id;
  const project = (
    await a(`/v1/companies/${company}/projects`, { slug: 'commerce', name: 'Commerce' })
  ).id;
  const product = (await a(`/v1/companies/${company}/products`, { slug: 'shop', name: 'Shop' })).id;
  const app = (
    await a(`/v1/companies/${company}/applications`, {
      slug: 'commerce-api',
      name: 'Commerce API',
      productId: product,
      owningProjectId: project,
    })
  ).id;
  const repository = await a(`/v1/applications/${app}/repositories`, {
    url: 'https://github.com/acme/orders',
  });
  const iface = (
    await a(`/v1/applications/${app}/interfaces`, { slug: 'orders', name: 'Orders API' })
  ).id;
  const contract = JSON.parse(
    readFileSync(new URL('../fixtures/commerce-orders.v1.openapi.json', import.meta.url), 'utf8'),
  );
  await a(`/v1/interfaces/${iface}/versions`, {
    semanticVersion: '1.0.0',
    environments: ['staging'],
    requiredScopes: [],
    contract,
  });
  const requirement = (
    await a(`/v1/projects/${project}/requirements`, { statement: 'Orders can be exported' })
  ).id;
  const task = (await a(`/v1/projects/${project}/tasks`, { title: 'Export orders as CSV' })).id;
  await a(`/v1/companies/${company}/departments`, { slug: 'platform', name: 'Platform' });
  const policy = await a(`/v1/companies/${company}/execution-policy`);
  const route = (policy.allowedModelRoutes as string[])[0]!;
  const lead = (
    await a(`/v1/companies/${company}/agents`, {
      slug: 'lead',
      name: 'Lead',
      roleTitle: 'Engineering lead',
      instructions: 'Review the plan.',
      modelRoute: route,
    })
  ).id;
  const builder = await a(`/v1/companies/${company}/agents`, {
    slug: 'builder',
    name: 'Builder',
    roleTitle: 'Engineer',
    instructions: 'Build what the task asks.',
    modelRoute: route,
  });
  await a(
    `/v1/agents/${builder.id}`,
    { reportsToAgentId: lead },
    { method: 'PATCH', ifMatch: builder.version },
  );
  await a(`/v1/companies/${company}/model-endpoints`, {
    alias: 'lab',
    baseUrl: 'https://models.example.test/v1',
    credentialRef: null,
    pricePer1kPromptMicros: 100,
    pricePer1kCompletionMicros: 200,
  });
  await a(
    `/v1/companies/${company}/secrets/HOOK_SECRET`,
    { value: 'hook-signing-secret-0123456789' },
    { method: 'PUT' },
  );
  await a(`/v1/companies/${company}/knowledge`, {
    kind: 'decision',
    title: 'Refunds within 30 days',
    body: 'Refunds are accepted for 30 days after delivery.',
  });
  const sub = (
    await a(`/v1/companies/${company}/event-subscriptions`, {
      name: 'Orders feed',
      eventTypes: ['ConnectionCreated'],
      targetUrl: 'https://hooks.example.test/aicos',
      secretRef: 'vault:HOOK_SECRET',
    })
  ).id;
  await a(`/v1/companies/${company}/signal-sources`, {
    name: 'Pager',
    secretRef: 'vault:HOOK_SECRET',
  });
  await a(`/v1/companies/${company}/signals`, {
    kind: 'incident',
    severity: 'low',
    title: 'Slow checkout',
    details: 'p95 above 2 s.',
  });
  // Delivery history of one event: eight failed attempts, the last dead-lettered.
  const su = new pg.Client({ connectionString: pgUrl('postgres', 'aicos') });
  await su.connect();
  const ev = (
    await su.query<{ id: string }>(
      `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload, published_at)
       VALUES ($1,'ConnectionCreated','company',$2,1,'{}', now()) RETURNING id`,
      [tenant, company],
    )
  ).rows[0]!.id;
  for (let n = 1; n <= 8; n++)
    await su.query(
      `INSERT INTO event_deliveries (tenant_id, company_id, subscription_id, event_id, event_type, attempt, outcome, error, duration_ms)
       VALUES ($1,$2,$3,$4,'ConnectionCreated',$5,$6,'HTTP 503',12)`,
      [tenant, company, sub, ev, n, n === 8 ? 'dead_lettered' : 'failed'],
    );
  // The worker normally creates these records after a coding run. An unbound interface lets
  // the check run against a recorded head without contacting a third-party repository.
  await su.query(
    `WITH completed_run AS (
       INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version,
         instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits,
         effective_tools, initiated_by, state, outcome, ended_at)
       SELECT t.tenant_id, t.company_id, t.project_id, t.id, ag.id, ag.version,
              ag.instructions_digest, 'test', 'recorded', 'test', 'e2e-pr-' || t.id,
              '{"maxSteps":2,"maxToolCalls":1,"maxTotalTokens":1000,"maxDurationSeconds":60}', '{}',
              t.created_by, 'succeeded', 'completed_unverified', now()
         FROM tasks t JOIN agents ag ON ag.id=$2 AND ag.company_id=t.company_id
         WHERE t.id=$1 RETURNING id, tenant_id, company_id, task_id)
     INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url,
         head_branch, head_sha, base_branch, base_sha, state, observed_at)
       SELECT tenant_id, company_id, $3, task_id, id, 42, 'https://github.com/acme/orders/pull/42',
              'feature', repeat('1',40), 'main', repeat('2',40), 'open', now()
         FROM completed_run`,
    [task, builder.id, repository.id],
  );
  await su.end();

  const { context, page } = await login(browser, 'alice@alpha.test');
  const c = `/t/${tenant}/c/${company}`;

  // ---- Worker pools: create (token shown once), revoke after an explicit confirmation.
  const poolsPage = await page.goto(`${c}/worker-pools`);
  // The token page is never stored by the browser (no back/forward cache restore of it).
  expect(poolsPage?.headers()['cache-control']).toContain('no-store');
  await expect(page.getByRole('navigation', { name: 'Company sections' })).toContainText(
    'Worker pools',
  );
  await expect(page.getByText('No worker pools yet.')).toBeVisible();
  await a11y(page, 'worker pools (empty)');
  await reflows(page, 'worker pools');
  // The form is a dialog behind the header button; the token stays in it until it is closed.
  const newPool = page.getByRole('dialog', { name: 'New worker pool' });
  await reachInDialog(page, 'New worker pool', 'Pool name');
  await page.keyboard.type('Build servers');
  await reach(page, 'Create pool', 10, true);
  await page.keyboard.press('Enter'); // keyboard-only create
  await expect(status(newPool)).toContainText('Created worker pool Build servers.');
  const tokenField = newPool.getByLabel('Pool token for Build servers');
  await expect(tokenField).toHaveValue(/^aicos_pool_/);
  await a11y(page, 'worker pools (token shown)');
  const shown = await tokenField.inputValue();
  await page.reload();
  await expect(page.getByRole('cell', { name: 'Build servers', exact: true })).toBeVisible();
  expect(await page.content()).not.toContain(shown); // never shown again
  const revoke = page.getByRole('group', { name: 'Revoke Build servers' });
  await revoke.getByRole('button', { name: 'Revoke Build servers' }).click();
  // Irreversible: a confirmation dialog asks first (docs/design/enterprise-ui.md).
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toContainText('Revoke Build servers?');
  // Nothing changed yet. (By tag: the page behind an open dialog is hidden from roles.)
  await expect(
    page
      .locator('td')
      .filter({ hasText: /^Active/ })
      .first(),
  ).toBeVisible();
  await confirm.getByRole('button', { name: 'Revoke Build servers' }).click();
  await expect(page.getByRole('cell', { name: /^Revoked/ })).toBeVisible();

  // ---- Secrets: names only; set, replace (with a stale-version conflict), revoke.
  await page.goto(`${c}/secrets`);
  await expect(page.getByRole('cell', { name: 'vault:HOOK_SECRET' })).toBeVisible();
  await a11y(page, 'secrets');
  await reflows(page, 'secrets');
  await reachInDialog(page, 'Add a secret', 'Store secret');
  const add = page.getByRole('dialog', { name: 'Add a secret' });
  await add.getByLabel('Name').fill('OPENAI_API_KEY');
  await expect(add.getByLabel('Value')).toHaveAttribute('type', 'password');
  await expect(add.getByLabel('Value')).toHaveAttribute('autocomplete', 'off');
  await add.getByLabel('Value').fill('sk-test-never-shown-0123');
  await add.getByRole('button', { name: 'Store secret' }).click();
  await expect(
    page.getByText('Stored OPENAI_API_KEY. Reference it as vault:OPENAI_API_KEY.'),
  ).toBeVisible();
  await expect(add).toHaveCount(0);
  await expect(page.getByRole('cell', { name: 'vault:OPENAI_API_KEY' })).toBeVisible();
  expect(await page.content()).not.toContain('sk-test-never-shown-0123');
  // Someone else replaces HOOK_SECRET after this page loaded: the form shows the current version.
  const hook = page.getByRole('group', { name: 'HOOK_SECRET' });
  await a(
    `/v1/companies/${company}/secrets/HOOK_SECRET`,
    { value: 'rotated-elsewhere-0123456789' },
    { method: 'PUT', ifMatch: 1 },
  );
  await hook.getByRole('button', { name: /^Replace value/ }).click();
  const replace = page.getByRole('dialog', { name: 'Replace the value of HOOK_SECRET' });
  await replace.getByLabel('New value for HOOK_SECRET').fill('mine-0123456789');
  await replace.getByRole('button', { name: 'Replace value' }).click();
  await expect(alert(replace)).toContainText('changed since you opened it');
  await expect(replace.getByText('Secret HOOK_SECRET now (version 2):')).toBeVisible();
  await expect(replace.getByLabel('New value for HOOK_SECRET')).toHaveValue(''); // never echoed
  await a11y(page, 'secrets (conflict)');
  // No reload: the re-rendered form is bound to the version it just showed.
  await replace.getByLabel('New value for HOOK_SECRET').fill('mine-0123456789');
  await replace.getByRole('button', { name: 'Replace value' }).click();
  await expect(page.getByText('Replaced the value of HOOK_SECRET (version 3).')).toBeVisible();
  await expect(replace).toHaveCount(0);
  const key = page.getByRole('group', { name: 'OPENAI_API_KEY' });
  await key.getByRole('button', { name: 'Revoke OPENAI_API_KEY' }).click();
  await expect(confirm).toContainText('Revoke OPENAI_API_KEY?');
  await confirm.getByRole('button', { name: 'Revoke OPENAI_API_KEY' }).click();
  await expect(
    page.getByRole('row', { name: /OPENAI_API_KEY/ }).getByRole('cell', { name: 'Revoked' }),
  ).toBeVisible();

  // ---- AI employees: tabs; agent edit in a drawer, execution policy in dollars, approval
  // policy, endpoint edit. Saved forms close and confirm with a toast.
  await page.goto(`${c}/agents`);
  await expect(page.getByRole('heading', { level: 1, name: 'AI employees' })).toBeVisible();
  const sections = page.getByRole('navigation', { name: 'AI employee sections' });
  await expect(sections.getByRole('link', { name: /Employees/ })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await a11y(page, 'agents');
  await reflows(page, 'agents');
  const drawer = page.getByRole('dialog');
  // Retiring is permanent: it is its own action and asks first.
  await page.getByRole('button', { name: 'Edit Lead' }).click();
  await drawer.getByRole('button', { name: /^Retire Lead/ }).click();
  await expect(confirm).toContainText('Retire this AI employee?');
  expect((await a(`/v1/agents/${lead}`)).status).toBe('active'); // nothing changed yet
  await confirm.getByRole('button', { name: 'Retire Lead' }).click();
  await expect(page.getByRole('cell', { name: 'Retired' })).toBeVisible();
  // A retired employee has no Edit; Builder still reports to it and keeps that line unless changed.
  await expect(page.getByRole('button', { name: 'Edit Lead' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Edit Builder' }).click();
  await a11y(page, 'agent edit open');
  await expect(drawer.getByLabel('Reports to')).toHaveValue(lead);
  await expect(drawer.getByLabel('Reports to').locator('option:checked')).toHaveText(
    'Lead, Engineering lead (retired)',
  );
  await drawer.getByLabel('Status').selectOption('paused');
  await drawer.getByLabel('Department').selectOption({ label: 'Platform' });
  await drawer.getByLabel('Design role').selectOption('product_designer');
  await drawer.getByRole('button', { name: 'Save Builder' }).click();
  await expect(page.getByText('Saved Builder (version 3).')).toBeVisible();
  await expect(drawer).toHaveCount(0);
  await expect(page.getByRole('cell', { name: 'Paused' })).toBeVisible();
  expect((await a(`/v1/agents/${builder.id}`)).reportsToAgentId).toBe(lead);

  await sections.getByRole('link', { name: 'Execution policy' }).click();
  await expect(page).toHaveURL(/tab=policy/);
  await a11y(page, 'execution policy');
  await page.getByRole('button', { name: 'Change policy' }).click();
  await drawer.getByLabel('Cost per run (US dollars)').fill('abc');
  await drawer.getByRole('button', { name: 'Save policy' }).click();
  await expect(drawer.getByText('Enter an amount in dollars')).toBeVisible();
  await drawer.getByLabel('Cost per run (US dollars)').fill('0.75');
  await drawer.getByRole('button', { name: 'Save policy' }).click();
  await expect(page.getByText(/Policy saved/)).toBeVisible();
  await expect(page.getByText(/\$0\.75 model cost/)).toBeVisible();

  // A fading toast has semi-transparent text; let it leave before the contrast scan.
  await page.mouse.move(0, 0); // a pointer resting on the toast pauses it
  await expect(page.getByText(/Policy saved/)).toHaveCount(0);
  await sections.getByRole('link', { name: 'Approval policies' }).click();
  await expect(page).toHaveURL(/tab=approvals/);
  await a11y(page, 'approval policies');
  await reflows(page, 'approval policies');
  await page.getByRole('button', { name: /^Change\s*: Merge a pull request$/ }).click();
  await drawer.getByLabel('Approvals needed').fill('2');
  await drawer.getByRole('button', { name: 'Save approval policy' }).click();
  await expect(page.getByText(/Saved the pull_request\.merge policy/)).toBeVisible();
  await expect(
    page
      .getByRole('row', { name: /Merge a pull request/ })
      .getByRole('cell', { name: '2', exact: true }),
  ).toBeVisible();

  await sections.getByRole('link', { name: /Model endpoints/ }).click();
  await expect(page).toHaveURL(/tab=endpoints/);
  await page.getByRole('button', { name: 'Edit endpoint lab' }).click();
  await drawer.getByLabel('API key reference').fill('vault:HOOK_SECRET');
  await drawer.getByRole('button', { name: 'Save lab' }).click();
  await expect(page.getByText('Saved endpoint lab (version 2).')).toBeVisible();
  await expect(page.getByRole('cell', { name: 'vault:HOOK_SECRET' })).toBeVisible();
  await expect(page.getByText('Saved endpoint lab (version 2).')).toHaveCount(0); // toast gone
  await a11y(page, 'model endpoints (after edits)');

  // ---- Blueprints: create, capture (versions with digest), dry-run plan in Beta, apply.
  await page.goto(`${c}/blueprints`);
  await expect(page.getByText('No blueprints yet.')).toBeVisible();
  await a11y(page, 'blueprints (empty)');
  await page.getByRole('button', { name: 'New blueprint' }).click();
  const newBp = page.getByRole('dialog', { name: 'New blueprint' });
  await newBp.getByLabel('Blueprint name').fill('Acme starter');
  await newBp.getByRole('button', { name: 'Create blueprint' }).click();
  await expect(page.getByText('Created blueprint Acme starter.')).toBeVisible();
  await expect(newBp).toHaveCount(0);
  await reach(page, 'Capture new version of Acme starter');
  await page.keyboard.press('Enter');
  await expect(page.getByText(/Captured version 1: 1 departments, \d+ AI employees/)).toBeVisible();
  await expect(page.getByRole('table', { name: 'Versions of Acme starter' })).toContainText(
    'sha256:',
  );
  await a11y(page, 'blueprints (versions)');
  await reflows(page, 'blueprints');
  await page.goto(`/t/${tenant}/c/${beta}/blueprints`);
  await page
    .getByLabel('Blueprint version', { exact: true })
    .selectOption({ label: 'Acme starter, version 1' });
  await page.getByRole('button', { name: 'Preview plan' }).click();
  await expect(
    page.getByRole('heading', { name: 'Plan for Acme starter, version 1' }),
  ).toBeVisible();
  const plan = page.getByRole('table', { name: 'Plan for Acme starter, version 1' });
  await expect(plan).toContainText('Department');
  await expect(plan).toContainText('Create: missing here');
  await expect(page.getByLabel('Include weaker policies')).toBeVisible();
  await a11y(page, 'blueprint plan');
  await reflows(page, 'blueprint plan');
  const applyRegion = page.getByRole('region', { name: 'Apply to Beta' });
  await applyRegion.getByRole('button', { name: 'Apply this plan' }).click();
  await expect(status(applyRegion)).toContainText(/Applied: \d+ created/);

  // ---- Knowledge: edit (supersede), invalidate, ingest failures.
  await page.goto(`${c}/knowledge`);
  await expect(page.getByRole('heading', { name: 'Automatic recording failures' })).toBeVisible();
  await expect(page.getByText('No failures.')).toBeVisible();
  await a11y(page, 'knowledge');
  await reflows(page, 'knowledge');
  await page.getByRole('link', { name: 'Edit or invalidate “Refunds within 30 days”' }).click();
  const edit = page.getByRole('region', { name: 'Edit “Refunds within 30 days”' });
  await expect(edit).toBeVisible();
  await a11y(page, 'knowledge edit');
  await edit.getByLabel('Content').fill('Refunds are accepted for 45 days after delivery.');
  await edit.getByLabel('Title').fill('Refunds within 45 days');
  await edit.getByRole('button', { name: 'Save new version' }).click();
  await expect(
    page.getByText(/superseded by a newer version and can no longer be changed/i),
  ).toBeVisible();
  await page.getByRole('link', { name: 'Open the newer version' }).click();
  const edit2 = page.getByRole('region', { name: 'Edit “Refunds within 45 days”' });
  await edit2.getByLabel('Why it is wrong').fill('The refund window is set by each market.');
  await edit2.getByRole('button', { name: 'Invalidate entry' }).click();
  await expect(confirm).toContainText('Invalidate this entry?');
  await confirm.getByRole('button', { name: 'Invalidate entry' }).click();
  await expect(edit2.getByText(/invalidated and can no longer be changed/i)).toBeVisible();

  // ---- Integrations: delivery log with rounds; retry a dead-lettered event.
  await page.goto(`${c}/integrations?tab=subscriptions`);
  await page.getByText('Delivery log for Orders feed').click();
  const log = page.getByRole('table', { name: 'Delivery attempts for Orders feed, newest first' });
  await expect(log).toContainText('Dead-lettered: no more automatic retries');
  await a11y(page, 'integrations (delivery log)');
  await reflows(page, 'integrations');
  const retry = page.getByRole('group', { name: `Retry event ${ev.slice(0, 8)}` });
  await retry.getByRole('button', { name: `Retry ConnectionCreated ${ev.slice(0, 8)}` }).click();
  await expect(status(retry)).toContainText('Queued round 2');

  // ---- Incidents: assign from the triage queue; disable a signal source after confirmation.
  await page.goto(`${c}/incidents`);
  const assign = page.getByRole('button', { name: 'Assign “Slow checkout”' });
  await expect(assign).toBeVisible();
  await a11y(page, 'incidents (triage)');
  await reflows(page, 'incidents');
  await assign.click();
  const triage = page.getByRole('group', { name: 'Assign “Slow checkout”' });
  await expect(triage).toBeVisible();
  await a11y(page, 'incidents (assign dialog)');
  await triage
    .getByLabel('Application for “Slow checkout”')
    .selectOption({ label: 'Commerce API' });
  await triage.getByRole('button', { name: 'Assign to application' }).click();
  await expect(page.getByText('Every open signal names its application.')).toBeVisible();
  // Signed webhook sources sit on the Settings tab.
  await page.goto(`${c}/incidents?tab=settings`);
  await expect(page.getByRole('region', { name: /^Signed webhook sources/ })).toBeVisible();
  await a11y(page, 'incidents (sources)');
  await reflows(page, 'incidents (settings)');
  const disable = page
    .locator('form')
    .filter({ has: page.getByRole('button', { name: /disable Pager/i }) });
  await disable.getByRole('button', { name: 'Disable Pager' }).click();
  await expect(confirm).toContainText('Disable Pager?');
  await confirm.getByRole('button', { name: 'Disable Pager' }).click();
  await expect(
    page.getByRole('row', { name: /^Pager/ }).getByRole('cell', { name: 'Disabled', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Disable Pager' })).toHaveCount(0);

  // ---- Task page: tracker link form (the repository has no GitHub connection: a real refusal).
  // The tracker sits on the task's Evidence tab (docs/design/enterprise-ui.md).
  await page.goto(`/t/${tenant}/task/${task}?tab=evidence`);
  const impact = page.getByRole('region', { name: 'Consumer impact' });
  await expect(impact).toContainText('Not checked yet');
  await impact.getByRole('button', { name: 'Run check for pull request #42' }).click();
  await expect(impact).toContainText('Nothing to check');
  await page.reload();
  await expect(impact).toContainText(
    'No interface of this application has a source file in this repository.',
  );
  const tracker = page.getByRole('region', { name: 'Issue tracker' });
  await expect(tracker.getByRole('button', { name: 'Link an issue' })).toBeVisible();
  await a11y(page, 'task (tracker)');
  await reflows(page, 'task');
  await reachInDialog(page, 'Link an issue', 'Link issue');
  const link = page.getByRole('dialog', { name: 'Link an issue' });
  await expect(link.getByLabel('Repository')).toBeVisible();
  await a11y(page, 'task (link an issue)');
  await link.getByRole('button', { name: 'Link issue' }).click();
  await expect(alert(link)).not.toBeEmpty();

  // ---- Application: asset graph as a nested list, with filters.
  await page.goto(`/t/${tenant}/a/${app}?tab=dependencies`);
  const graph = page.getByRole('region', { name: 'Asset graph' });
  const tree = graph.getByRole('list', { name: 'Assets related to Commerce API' });
  await expect(tree).toContainText('Orders API');
  await expect(tree).toContainText('acme/orders');
  await a11y(page, 'application (asset graph)');
  await reflows(page, 'application');
  await graph.getByLabel('Direction').selectOption('up');
  await graph.getByRole('button', { name: 'Show graph' }).click();
  await expect(page).toHaveURL(/direction=up/);
  await expect(graph.getByRole('list', { name: 'Assets related to Commerce API' })).toContainText(
    'Shop',
  );

  // ---- Requirement: link an interface version through the searchable picker.
  await page.goto(`/t/${tenant}/r/${requirement}`);
  const iv = page.getByRole('region', { name: /^Interface versions/ });
  await expect(iv.getByText('No linked interface versions.')).toBeVisible();
  await a11y(page, 'requirement links');
  await iv.getByRole('button', { name: 'Link interface version' }).click();
  const linkIv = page.getByRole('dialog', { name: 'Link interface version' });
  await linkIv.getByRole('combobox', { name: 'Search' }).fill('orders');
  await linkIv.getByRole('option', { name: /^Commerce API: Orders API 1\.0\.0/ }).click();
  await linkIv.getByRole('button', { name: 'Link interface version' }).click();
  await expect(iv.getByRole('link', { name: '1.0.0' })).toBeVisible();
  await context.close();
});

test('admin pages as a member: no write controls, and the API refuses the writes', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  // ---- Arrange through the API: an owner's company with a secret, a pool and a blueprint.
  const alice = await token('alice@alpha.test');
  const dave = await token('dave@alpha.test');
  const tenant = (
    await caller(alice)('/v1/tenants', { slug: `admin-m-${run}`, name: `Admin member ${run}` })
  ).id;
  const a = caller(alice, tenant);
  const inv = await caller(alice)(`/v1/tenants/${tenant}/invitations`, { role: 'member' });
  await caller(dave)('/v1/invitations/redeem', { code: inv.code });
  const company = (
    await caller(alice)(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })
  ).id;
  await a(
    `/v1/companies/${company}/secrets/HOOK_SECRET`,
    { value: 'hook-signing-secret-0123456789' },
    { method: 'PUT' },
  );
  const pool = (await a(`/v1/companies/${company}/worker-pools`, { name: 'Build servers' })).id;
  await a(`/v1/companies/${company}/blueprints`, { name: 'Starter' });

  // ---- The member's views: readable, accessible, and without any write form.
  const { context, page } = await login(browser, 'dave@alpha.test');
  const c = `/t/${tenant}/c/${company}`;

  await page.goto(`${c}/secrets`);
  await expect(
    page.getByText('Only owners and admins can see or change the company’s secrets.'),
  ).toBeVisible();
  await expect(page.getByText('vault:HOOK_SECRET')).toHaveCount(0);
  await expect(page.locator('main')).toBeVisible();
  await expect(
    page.getByRole('button', { name: /Add a secret|Store secret|Replace value|Set value|Revoke/ }),
  ).toHaveCount(0);
  await expect(page.locator('main form')).toHaveCount(0);
  await a11y(page, 'secrets (member)');

  await page.goto(`${c}/worker-pools`);
  await expect(page.getByRole('cell', { name: 'Build servers' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Revoke|Create|New worker pool/ })).toHaveCount(0);
  await expect(page.locator('main form')).toHaveCount(0);
  await a11y(page, 'worker pools (member)');

  await page.goto(`${c}/blueprints`);
  await expect(page.getByRole('group', { name: /Starter/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /New blueprint|Create blueprint/ })).toHaveCount(0);
  await expect(page.getByRole('region', { name: /^Apply to/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Capture new version/ })).toHaveCount(0);
  await a11y(page, 'blueprints (member)');
  await context.close();

  // ---- Hiding is not the control: the API refuses the same writes for the member (403).
  const asDave = async (path: string, method: string, body?: unknown) =>
    (
      await fetch(`${API}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${dave}`,
          'content-type': 'application/json',
          'x-tenant-id': tenant,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    ).status;
  expect(
    await asDave(`/v1/companies/${company}/secrets/OTHER`, 'PUT', { value: 'member-value-0123' }),
  ).toBe(403);
  expect(await asDave(`/v1/companies/${company}/worker-pools`, 'POST', { name: 'Mine' })).toBe(403);
  expect(await asDave(`/v1/worker-pools/${pool}/revoke`, 'POST', {})).toBe(403);
  expect(await asDave(`/v1/companies/${company}/blueprints`, 'POST', { name: 'Mine' })).toBe(403);
});

test('company home as an auditor: outline readable, no write controls, API refuses', async ({
  browser,
}) => {
  const alice = await token('alice@alpha.test');
  const carol = await token('carol@alpha.test');
  const tenant = (
    await caller(alice)('/v1/tenants', { slug: `home-a-${run}`, name: `Home auditor ${run}` })
  ).id;
  const inv = await caller(alice)(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' });
  await caller(carol)('/v1/invitations/redeem', { code: inv.code });
  const a = caller(alice, tenant);
  const company = (await a(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' })).id;
  const objective = (await a(`/v1/companies/${company}/objectives`, { title: 'Launch' })).id;
  await a(`/v1/companies/${company}/projects`, {
    slug: 'signup',
    name: 'Signup',
    objectiveId: objective,
  });

  const { context, page } = await login(browser, 'carol@alpha.test');
  await page.goto(`/t/${tenant}/c/${company}`);
  await expect(page.getByRole('heading', { name: 'Launch' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Signup' })).toBeVisible();
  await expect(page.getByTestId('project-status-line')).toContainText('1 active');
  await expect(page.getByText(/Read-only/)).toBeVisible();
  await expect(
    page.getByRole('button', { name: /New project|New objective|New department|Edit company/ }),
  ).toHaveCount(0);
  await a11y(page, 'company home (auditor)');
  await context.close();

  const asCarol = (path: string, body: unknown) =>
    fetch(`${API}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${carol}`,
        'content-type': 'application/json',
        'x-tenant-id': tenant,
      },
      body: JSON.stringify(body),
    }).then((r) => r.status);
  expect(await asCarol(`/v1/companies/${company}/projects`, { slug: 'mine', name: 'Mine' })).toBe(
    403,
  );
  expect(await asCarol(`/v1/companies/${company}/objectives`, { title: 'Mine' })).toBe(403);
});

test('company projects and project tasks remain reachable after the first hundred records', async ({
  browser,
}) => {
  const user = 'alice@alpha.test';
  const tok = await token(user);
  const tenant = (await caller(tok)('/v1/tenants', { name: 'Pagination', slug: `pages-${run}` }))
    .id;
  const api = caller(tok, tenant);
  const company = (await api(`/v1/tenants/${tenant}/companies`, { name: 'Studio', slug: 'studio' }))
    .id;
  const projects = `/v1/companies/${company}/projects`;
  for (let i = 1; i <= 100; i++) await api(projects, { name: `Project ${i}`, slug: `p-${i}` });
  const project = (await api(projects, { name: 'Project 101', slug: 'p-101' })).id;
  for (let i = 1; i <= 101; i++) await api(`/v1/projects/${project}/tasks`, { title: `Task ${i}` });

  const { page } = await login(browser, user);
  await page.goto(`/t/${tenant}/c/${company}`);
  await page.getByRole('navigation', { name: 'Project pages' }).getByText('Next page').click();
  await page.getByRole('link', { name: 'Project 101', exact: true }).click();
  // Active tasks list newest change first, 50 per page (ADR-0144): the newest is on the first
  // page and the oldest is reached by paging forward.
  const pages = page.getByRole('navigation', { name: 'Task pages' });
  const first = page.getByRole('link', { name: 'Task 1', exact: true });
  await expect(page.getByRole('link', { name: 'Task 101', exact: true })).toBeVisible();
  for (let i = 0; i < 3 && !(await first.isVisible()); i++) {
    const before = page.url();
    await pages.getByText('Next page').click();
    await page.waitForURL((u) => u.toString() !== before);
  }
  await expect(first).toBeVisible();
  await pages.getByText('First page').click();
  await expect(page.getByRole('link', { name: 'Task 101', exact: true })).toBeVisible();
  await page.context().close();
});
