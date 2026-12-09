import { chromium, type Page, type Locator } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const origin = 'http://localhost:3000';
const reportFile = join(process.cwd(), 'test-results', 'walkthrough-report.json');
const suffix = Date.now().toString(36);
const model = 'ollama:qwen3:4b';
const desktop = { width: 1440, height: 900 };
const phone = { width: 375, height: 812 };
const ids: Record<string, string> = {};
type Event = {
  kind: 'console' | 'pageerror' | 'response';
  text?: string;
  url?: string;
  type?: string;
  status?: number;
  method?: string;
  statusText?: string;
};
type Step = {
  group: string;
  name: string;
  ok: boolean;
  error?: string;
  url?: string;
  events: Event[];
  checks: Array<Record<string, unknown>>;
  details: Record<string, unknown>;
};
const steps: Step[] = [];
let group = 'Setup';
let page: Page;
let active: Step | undefined;
const outside: Event[] = [];
const record = (e: Event) => (active?.events ?? outside).push(e);
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
function currentStep(): Step {
  assert(active, 'Expected an active walkthrough step');
  return active;
}
function fail(s: Step, message: string) {
  s.ok = false;
  s.error = [s.error, message].filter(Boolean).join('\n');
}
function save() {
  const tmp = reportFile + '.' + process.pid + '.tmp';
  mkdirSync(dirname(reportFile), { recursive: true });
  writeFileSync(
    tmp,
    JSON.stringify({ suffix, origin, ids, steps, unassignedEvents: outside }, null, 2),
  );
  renameSync(tmp, reportFile);
}
async function step(name: string, action: () => Promise<void>) {
  const s: Step = {
    name,
    group,
    ok: true,
    events: [],
    checks: [],
    details: {},
  };
  steps.push(s);
  active = s;
  try {
    await action();
  } catch (e) {
    fail(s, errorText(e));
  } finally {
    if (page) s.url = page.url();
    if (s.events.length) fail(s, s.events.length + ' browser error event(s)');
    active = undefined;
    save();
    console.log(group, s.ok ? 'PASS' : 'FAIL', name, s.error?.split('\n')[0] ?? '');
  }
}
function id(key: string) {
  assert(ids[key], 'Requires a successfully created ' + key);
  return ids[key];
}
const tenant = () => '/t/' + id('tenant');
const company = () => tenant() + '/c/' + id('company');
const entity = (segment: string, key: string) => tenant() + '/' + segment + '/' + id(key);
const sessions = () => company() + '/cowork/sessions';
const session = () => sessions() + '/' + id('session');
const btn = (name: string | RegExp, root: Page | Locator = page) =>
  root.getByRole('button', { name, exact: true });
const field = (name: string, root: Page | Locator = page) => root.getByLabel(name, { exact: true });
const dialog = () => page.getByRole('dialog');
const visible = (l: Locator) => l.waitFor({ state: 'visible' });
async function closeDialog(submit?: Locator) {
  if (submit) await submit.click();
  else await page.keyboard.press('Escape');
  await dialog().waitFor({ state: 'hidden' });
  // The scrim can still be fading after the dialog leaves the accessibility tree.
  await delay(150);
}
async function capture(key: string, base: string) {
  const re = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  await page.waitForURL(
    (u) =>
      u.origin === origin &&
      u.pathname.startsWith(base + '/') &&
      re.test(u.pathname.slice(base.length + 1)),
  );
  ids[key] = new URL(page.url()).pathname.slice(base.length + 1);
}
async function go(path: string) {
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  const target = new URL(path, origin);
  assert.equal(new URL(page.url()).pathname, target.pathname, 'Unexpected redirect from ' + path);
}
async function inspect() {
  const s = currentStep();
  const url = new URL(page.url());
  assert.equal(url.origin, origin);
  assert(!/\/(?:_error|404|500|error)(?:\/|$)/i.test(url.pathname), url.href);
  await page.waitForLoadState('load');
  const h1 = page.locator('h1:visible').first();
  await visible(h1);
  const heading = await h1.innerText();
  const boundary = page.getByRole('heading', {
    name: /Application error|Something went wrong|This page could not be loaded|^Not found$/i,
  });
  if (await boundary.count()) fail(s, 'Error heading: ' + (await boundary.first().innerText()));
  const layout = await page.evaluate(() => ({
    width: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  if (layout.scrollWidth > layout.width + 1)
    fail(s, 'Horizontal overflow at ' + JSON.stringify(layout));
  const check: Record<string, unknown> = { url: url.href, heading, ...layout };
  s.checks.push(check);
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  check.violations = violations.map(({ id, impact, help, helpUrl, nodes }) => ({
    id,
    impact,
    help,
    helpUrl,
    nodes: nodes.map(({ target, failureSummary }) => ({
      target,
      failureSummary,
    })),
  }));
  if (violations.length)
    fail(s, 'axe at ' + layout.width + 'px: ' + violations.map((v) => v.id).join(', '));
}
type Nav = string | (() => Promise<void>);
async function visitAndCheck(
  name: string,
  pathOrNav: Nav,
  opts: {
    mobile?: boolean;
    onPhone?: () => Promise<void>;
    interact?: () => Promise<void>;
  } = {},
) {
  await step(name, async () => {
    await page.setViewportSize(desktop);
    if (typeof pathOrNav === 'string') await go(pathOrNav);
    else await pathOrNav();
    // Keep interaction failures independent of accessibility and reflow findings.
    try {
      await inspect();
    } catch (e) {
      fail(currentStep(), errorText(e));
    }
    if (opts.mobile) {
      try {
        await page.setViewportSize(phone);
        if (opts.onPhone) {
          try {
            await opts.onPhone();
          } catch (e) {
            fail(currentStep(), errorText(e));
          }
        }
        await inspect();
      } catch (e) {
        fail(currentStep(), errorText(e));
      } finally {
        await page.setViewportSize(desktop);
      }
    }
    if (opts.interact) {
      await opts.interact();
      await inspect();
    }
  });
}
const cv = (path: string, opts?: Parameters<typeof visitAndCheck>[2]) =>
  visitAndCheck(path || 'Company overview', () => go(company() + path), opts);
const tv = (path: string, opts?: Parameters<typeof visitAndCheck>[2]) =>
  visitAndCheck(path || 'Tenant overview', () => go(tenant() + path), opts);
async function authOrg() {
  await visitAndCheck('Sign in', async () => {
    await page.goto('/');
    const signIn = page
      .getByRole('link', { name: /^sign in$/i })
      .or(btn(/^sign in$/i))
      .first();
    if (new URL(page.url()).origin === origin && (await signIn.isVisible())) await signIn.click();
    if (new URL(page.url()).origin !== origin) {
      assert.equal(new URL(page.url()).origin, 'http://localhost:8080');
      await page.locator('#username').fill('alice@alpha.test');
      await page.locator('#password').fill('dev-only-Password1!');
      await page.locator('#kc-login').click();
    }
    await page.waitForURL(origin + '/');
  });
  await visitAndCheck('Create organization', async () => {
    await go('/');
    const more = page.getByText('Create another organization', { exact: true });
    if (await more.isVisible()) await more.click();
    await field('Organization name').fill('Walkthrough Org');
    await field('URL name').fill('wt-' + suffix);
    await btn('Create organization').click();
    await capture('tenant', '/t');
  });
  await tv('', {
    interact: async () => {
      await btn(/^(Create the first company|New company)$/).click();
      await field('Company name', dialog()).fill('Acme');
      await field('URL name', dialog()).fill('acme');
      await closeDialog(btn('Create company', dialog()));
      await capture('company', tenant() + '/c');
    },
  });
  await cv('', { mobile: true });
  await tv('/operations');
  await tv('/map');
  const note = 'Walkthrough auditor ' + suffix;
  await visitAndCheck('Invite auditor', async () => {
    await go(tenant());
    await btn('Invite a person').click();
    await field('Role', dialog()).selectOption('auditor');
    await field('Note for yourself', dialog()).fill(note);
    await btn('Create invitation link', dialog()).click();
    await visible(field('Invitation link', dialog()));
    await closeDialog();
  });
  await tv('/people/invitations', {
    interact: async () => {
      const row = page.getByRole('row').filter({ hasText: note }).filter({ hasText: 'Auditor' });
      await visible(row);
      await page.reload();
      await visible(row);
    },
  });
  await tv('/approvals');
  await tv('/settings/appearance', {
    interact: async () => {
      const dark = page.getByRole('radio', { name: /^Dark/ });
      const compact = page.getByRole('radio', { name: /^Compact/ });
      await dark.check();
      await compact.check();
      await btn('Save preferences').click();
      await visible(page.getByText('Saved on this device.', { exact: true }));
      await page.reload();
      await visible(page.getByRole('radio', { name: /^Dark/, checked: true }));
      await visible(page.getByRole('radio', { name: /^Compact/, checked: true }));
    },
  });
  await tv('/settings/appearance/typography');
}

const employee = 'cowork-qa';
const objective = () => entity('o', 'objective');
const project = () => entity('p', 'project');
const task = (key = 'task') => entity('task', key);
const criterion = 'Reply with exactly 42 and no other text.';
let recordedOutput = '';
async function readyTask(key: string, title: string) {
  await visitAndCheck('Create ' + key, async () => {
    await go(project());
    await btn(/^(New task|Create the first task)$/).click();
    await field('Title', dialog()).fill(title);
    await field('Acceptance criteria', dialog()).fill(criterion);
    await closeDialog(btn('Create task', dialog()));
    await capture(key, tenant() + '/task');
  });
  await visitAndCheck('Mark ' + key + ' ready', async () => {
    await go(task(key));
    await btn('Mark ready').click();
    await field('Reason', dialog()).fill('Scope and acceptance criterion agreed.');
    await closeDialog(btn('Mark ready', dialog()));
    await visible(
      page.locator('main p').filter({ hasText: 'Created by' }).getByText('Ready', { exact: true }),
    );
  });
}
async function modelAndWork() {
  await cv('/agents/models');
  await visitAndCheck('Save execution policy', async () => {
    await go(company() + '/agents/models');
    await page.getByRole('link', { name: 'Change execution policy', exact: true }).click();
    await btn('Change policy').click();
    const routes = field('Allowed models', dialog());
    const allowed = new Set((await routes.inputValue()).split(/\s+/).filter(Boolean));
    allowed.add(model);
    await routes.fill([...allowed].join(' '));
    await field('Read its task (read-only)', dialog()).check();
    await closeDialog(btn('Save policy', dialog()));
    await page.reload();
    await btn('Change policy').click();
    assert((await field('Allowed models', dialog()).inputValue()).split(/\s+/).includes(model));
    assert(await field('Read its task (read-only)', dialog()).isChecked());
    await closeDialog();
  });
  await cv('/agents', {
    interact: async () => {
      await btn('New AI employee').click();
      for (const [label, value] of Object.entries({
        Name: employee,
        'URL name': employee,
        Role: 'QA analyst',
        Instructions: 'Follow the task acceptance criteria. Answer directly and concisely.',
      })) {
        await field(label, dialog()).fill(value);
      }
      await field('Model', dialog()).selectOption(model);
      await field('Read its task (read-only)', dialog()).check();
      await closeDialog(btn('Add AI employee', dialog()));
      await visible(page.getByText('Added ' + employee + '.', { exact: true }));
    },
  });
  const gallery = '/agents/gallery';
  await cv(gallery, {
    interact: async () => {
      const catalog = page.getByRole('region', { name: /Canonical roles/ });
      for (const name of ['Cowork', 'Planning with Files', '3D Morph PPT']) {
        const row = catalog
          .getByRole('listitem')
          .filter({ has: page.getByRole('link', { name, exact: true }) });
        await visible(row.getByText(name === '3D Morph PPT' ? /^Not qualified$/ : /^Qualified\b/));
      }
    },
  });
  await visitAndCheck('Search role gallery', async () => {
    await go(company() + gallery);
    await field('Search roles').fill('mermaid');
    await btn('Search').click();
    await visible(
      page
        .getByRole('region', { name: /Canonical roles/ })
        .getByRole('link', { name: 'Beautiful Mermaid', exact: true }),
    );
    assert.equal(
      await page
        .getByRole('link', { name: 'Cowork', exact: true })
        .and(page.locator('[href*="catalog=cowork"]'))
        .count(),
      0,
    );
  });
  await visitAndCheck('Open Cowork role', async () => {
    await go(company() + gallery);
    await page
      .getByRole('region', { name: /Canonical roles/ })
      .getByRole('link', { name: 'Cowork', exact: true })
      .click();
    await page.waitForURL(origin + company() + gallery + '?catalog=cowork#catalog-role');
    await visible(page.locator('#catalog-role'));
  });
  for (const path of [
    '/agents/installed',
    '/agents/skills',
    '/agents/skills/chat-drafts',
    '/agents/roleplay-import',
  ])
    await cv(path);
  const blueprint = 'Acme starter';
  await cv('/blueprints', {
    interact: async () => {
      await btn('New blueprint').click();
      await field('Blueprint name', dialog()).fill(blueprint);
      await closeDialog(btn('Create blueprint', dialog()));
      await visible(btn('Capture new version of ' + blueprint));
    },
  });
  await visitAndCheck('Capture blueprint version', async () => {
    await go(company() + '/blueprints');
    await btn('Capture new version of ' + blueprint).click();
    await visible(
      page
        .getByRole('table', { name: 'Versions of ' + blueprint })
        .getByText(/sha256:/)
        .first(),
    );
  });
  await visitAndCheck('Create objective', async () => {
    await go(company());
    await btn('New objective').click();
    await field('Objective title', dialog()).fill('Verify local execution');
    await closeDialog(btn('Create objective', dialog()));
    await capture('objective', tenant() + '/o');
  });
  for (const path of ['/team', '/team/seats', '/team/mail', '/team/delegation']) {
    await visitAndCheck('Objective ' + path, () => go(objective() + path));
  }
  await visitAndCheck('Create project', async () => {
    await go(company());
    await btn(/^(Create the first project|New project)$/).click();
    await field('Project name', dialog()).fill('QA project');
    await page.locator('#project-slug').fill('qa-project');
    await closeDialog(btn('Create project', dialog()));
    await capture('project', tenant() + '/p');
  });
  await readyTask('task', 'Reply with 42');
  await visitAndCheck('Preview and start Ollama run', async () => {
    await go(task());
    await btn('Start a run').click();
    const select = field('AI employee', dialog());
    const option = select.locator('option').filter({ hasText: employee });
    const value = await option.getAttribute('value');
    assert(value);
    await select.selectOption(value);
    const preview = page.locator('#run-readiness');
    await visible(preview.getByText(model, { exact: true }));
    await visible(preview.getByText('task_details', { exact: true }));
    currentStep().details.preview = await preview.innerText();
    await closeDialog(btn('Start run', dialog()));
    await capture('run', tenant() + '/run');
  });
  await visitAndCheck('Wait for run and read output', async () => {
    await go(entity('run', 'run'));
    const facts = page.getByRole('group', { name: 'Run summary', exact: true });
    await visible(facts.getByText(model, { exact: true }));
    const end = Date.now() + 180_000;
    while (true) {
      if (await facts.getByText('Succeeded', { exact: true }).isVisible()) break;
      if (await facts.getByText(/^(Failed|Cancelled|Canceled|Abandoned)$/i).isVisible())
        throw new Error(await facts.innerText());
      const left = end - Date.now();
      assert(left > 0, 'Run did not succeed within 180 seconds');
      await delay(Math.min(2000, left));
      assert(Date.now() < end, 'Run did not succeed within 180 seconds');
      await page.reload({
        waitUntil: 'domcontentloaded',
        timeout: Math.min(30_000, end - Date.now()),
      });
    }
    const output = page
      .getByRole('region', { name: 'Agent output (unverified)' })
      .locator('p.whitespace-pre-wrap');
    await visible(output);
    recordedOutput = (await output.innerText()).trim();
    currentStep().details.output = recordedOutput;
    assert(recordedOutput === '42', 'Output did not meet the criterion: ' + recordedOutput);
  });
  await visitAndCheck('Review task acceptance', () => go(task()), {
    interact: async () => {
      await btn('Accept work').click();
      const accept = page.getByRole('region', { name: 'Accept work' });
      assert(recordedOutput === '42', 'Acceptance requires the recorded answer to be exactly 42');
      await field('Why it meets the criteria', accept).fill(
        'I checked the recorded output. It answers 42.',
      );
      await btn('Accept work', accept).click();
      await visible(
        page
          .locator('main p')
          .filter({ hasText: 'Created by' })
          .getByText('Accepted', { exact: true }),
      );
    },
  });
}

async function cowork() {
  await cv('/cowork', { mobile: true });
  await cv('/cowork/team');
  await cv('/cowork/activity');
  await cv('/cowork/sessions', {
    interact: async () => {
      const form = page.getByRole('region', { name: 'Start a session' });
      await field('Project', form).selectOption(id('project'));
      await field('Title', form).fill('Walkthrough session');
      await btn('Start session', form).click();
      await capture('session', sessions());
    },
  });
  await readyTask('sessionTask', 'Session check: reply with 42');
  await visitAndCheck('Review session turn and start', () => go(session()), {
    interact: async () => {
      const turns = page.getByRole('region', {
        name: 'Runs from this session',
      });
      await turns
        .getByRole('combobox', { name: 'What should the employee do?' })
        .fill('Reply with 42 for this session check.');
      await field('Ready task', turns).selectOption(id('sessionTask'));
      await field('AI employee', turns).selectOption({ label: employee });
      await btn('Review turn', turns).click();
      const preview = turns.getByRole('region', {
        name: 'What starting this does',
      });
      await visible(preview.getByText(employee, { exact: true }));
      await visible(preview.getByText('Session check: reply with 42', { exact: true }));
      currentStep().details.preview = await preview.innerText();
      await btn('Start this run', turns).click();
      await visible(turns.getByRole('article').getByRole('link', { name: 'Open run' }));
    },
  });
  await visitAndCheck('Session turn decisions', () => go(session()), {
    interact: async () => {
      await visible(page.getByRole('article').getByRole('link', { name: 'Open run' }));
      const error = page.getByText(
        /Questions and approvals could not be read|no longer see this turn.s questions/i,
      );
      assert(!(await error.isVisible()), 'Decision view reported an error');
      // The component omits its region when this turn has no questions, tools or commands.
      const cards = page.getByRole('region', {
        name: 'Questions, permissions and commands',
      });
      currentStep().details.decisions = await cards.allInnerTexts();
    },
  });
  for (const name of ['Context and cost of the latest run', 'Images and audio']) {
    await visitAndCheck(name, async () => {
      await go(session());
      const region = page.getByRole('region', { name });
      await visible(region);
      currentStep().details.view = (await region.innerText()).slice(0, 2000);
    });
  }
  await visitAndCheck('Session lifecycle review', async () => {
    await go(sessions() + '/review?action=archive&ids=' + id('session'));
    await visible(
      page
        .getByRole('list', { name: 'Sessions this changes' })
        .getByText('Walkthrough session', { exact: true }),
    );
  });
  for (const path of ['/routines', '/skill-draft']) {
    await visitAndCheck('Session ' + path, () =>
      go(sessions() + path + '?session=' + id('session')),
    );
  }
  // An ordinary message also supplies lineage links if the live turn was refused.
  await visitAndCheck('Session message for lineage', async () => {
    await go(session());
    if (!(await page.getByRole('link', { name: 'Fork from here' }).count())) {
      await field('Message').fill('Walkthrough lineage sample');
      await btn('Send').click();
    }
    await visible(page.getByRole('link', { name: 'Fork from here' }).first());
  });
  for (const [name, kind] of [
    ['Fork from here', 'fork'],
    ['Share an excerpt (@@)', 'share'],
  ] as const) {
    await visitAndCheck('Session lineage ' + kind, async () => {
      await go(session());
      await page.getByRole('link', { name, exact: true }).first().click();
      await page.waitForURL(
        (u) =>
          u.pathname === sessions() + '/lineage/' + kind &&
          u.searchParams.get('session') === id('session') &&
          !!u.searchParams.get('message'),
      );
    });
  }
  await cv('/routines', {
    interact: async () => {
      const title = 'Walkthrough one-shot';
      await field('Title').fill(title);
      await field('Instruction').fill('Reply with 42.');
      const due = new Date(Date.now() + 7200000).toISOString().slice(0, 16);
      await field('Local date and time').fill(due);
      await field('Time zone').fill('UTC');
      await btn('Preview').click();
      const preview = page.getByRole('region', { name: 'Preview' });
      await visible(preview.getByText(due.replace('T', ' ') + ' UTC').first());
      await btn('Approve one-shot', preview).click();
      await visible(page.getByRole('heading', { name: title, level: 1 }));
      await visible(page.getByText('Scheduled', { exact: true }).first());
    },
  });
  await cv('/routines/recurring/new');
}
async function integrations() {
  for (const path of [
    '/integrations',
    '/integrations/mcp',
    '/integrations/mcp/intake',
    '/integrations/channels',
    '/integrations/channels/adapters',
  ])
    await cv(path);
  await cv('/integrations/channels/adapters/slack', {
    mobile: true,
    onPhone: async () => {
      const region = page.getByRole('region', {
        name: 'Qualification records',
      });
      await region.focus();
      const before = await region.evaluate((el) => {
        if (el !== document.activeElement || el.scrollWidth <= el.clientWidth)
          throw Error('Table is not keyboard-scrollable');
        return el.scrollLeft;
      });
      await page.keyboard.press('ArrowRight');
      const handle = await region.elementHandle();
      assert(handle);
      try {
        await page.waitForFunction(
          ({ el, before }) => el.scrollLeft > before,
          { el: handle, before },
          { timeout: 3000 },
        );
      } finally {
        await handle.dispose();
      }
    },
  });
  await cv('/integrations/channels/adapters/wechat');
  await cv('/worker-pools', {
    interact: async () => {
      await btn('New worker pool').click();
      await field('Pool name', dialog()).fill('qa-pool');
      await btn('Create pool', dialog()).click();
      await visible(field('Pool token for qa-pool', dialog()));
      await closeDialog();
    },
  });
  await cv('/worker-pools/folders/batches');
  await cv('/knowledge', {
    interact: async () => {
      const title = 'Walkthrough project reference';
      await btn('Record knowledge').click();
      const form = dialog();
      await field('Kind', form).selectOption('fact');
      await field('Title', form).fill(title);
      await field('Content', form).fill('The walkthrough company is named Acme.');
      await field('Source', form).selectOption('api_spec');
      await form.getByLabel('Source link').fill(origin + company());
      await field('Source revision', form).fill(suffix);
      await closeDialog(btn('Record', form));
      await field('Search company knowledge').fill(title);
      await btn('Search').click();
      await page.getByRole('link', { name: title, exact: true }).click();
      await capture('knowledge', company() + '/knowledge');
    },
  });
  await cv('/portfolio');
  await visitAndCheck('/portfolio/register', () =>
    go(company() + '/portfolio/register?project=' + id('project')),
  );
  for (const path of [
    '/catalog',
    '/design-systems',
    '/changes',
    '/incidents',
    '/requests',
    '/secrets',
  ])
    await cv(path);
  await cv('/feedback', {
    mobile: true,
    interact: async () => {
      await field('Where it happened').selectOption('tasks');
      await field('What went wrong').fill('Walkthrough form check');
      await visible(btn('Save draft'));
      // Hydration warnings at any log level are recorded by the listener and fail this step.
    },
  });
  await visitAndCheck('Sign out', async () => {
    await go('/');
    await btn('Sign out').click();
    await page.waitForURL(origin + '/signed-out');
  });
}
async function main() {
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({
      baseURL: origin,
      viewport: desktop,
    });
    page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.setDefaultNavigationTimeout(30_000);
    page.on('console', (msg) => {
      if (msg.type() === 'error' || /hydrat(?:ion|ing)|418|423/i.test(msg.text()))
        record({
          kind: 'console',
          type: msg.type(),
          text: msg.text(),
          url: msg.location().url,
        });
    });
    page.on('pageerror', (e) => record({ kind: 'pageerror', text: e.stack ?? e.message }));
    page.on('response', (r) => {
      if (r.status() >= 400)
        record({
          kind: 'response',
          url: r.url(),
          status: r.status(),
          method: r.request().method(),
          statusText: r.statusText(),
        });
    });
    for (const [label, action] of [
      ['A', authOrg],
      ['B', modelAndWork],
      ['C', cowork],
      ['D', integrations],
    ] as const) {
      group = label;
      try {
        await action();
      } catch (e) {
        await step('Group failure', async () => {
          throw e;
        });
      }
    }
  } finally {
    await browser.close();
  }
}
main()
  .catch(async (e) => {
    await step('Walkthrough infrastructure', async () => {
      throw e;
    });
  })
  .finally(() => {
    save();
    console.table(
      steps.map((s) => ({
        group: s.group,
        step: s.name,
        ok: s.ok,
        events: s.events.length,
        checks: s.checks.length,
      })),
    );
    console.log(reportFile);
    if (steps.some((s) => !s.ok) || outside.length) process.exitCode = 1;
  });
