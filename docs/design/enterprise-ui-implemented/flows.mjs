/* global document */
// Exercises real interactions in the running app and prints PASS/FAIL per check.
//   node docs/design/enterprise-ui-implemented/flows.mjs <tenantId> <companyId> <taskId>
// Uses the records made by seed.mjs. Screenshots land next to this file as flow-*.png.
import { chromium } from '@playwright/test';

const [tenant, company, task] = process.argv.slice(2);
const out = new URL('.', import.meta.url).pathname;
const base = 'http://localhost:3000';
const C = `${base}/t/${tenant}/c/${company}`;
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(ok ? 'PASS' : 'FAIL', name, detail);
};

const browser = await chromium.launch();
async function signIn(user) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  await page.goto(base);
  await page.fill('#username', user);
  await page.fill('#password', 'dev-only-Password1!'); // DEV-ONLY realm user
  await page.click('#kc-login');
  await page.waitForURL(/localhost:3000\//);
  return page;
}
const shot = (page, name) => page.screenshot({ path: `${out}flow-${name}.png` });
const dialog = (page) => page.getByRole('dialog');

const page = await signIn('alice@alpha.test');

// 1. Failure path: an invalid URL name is explained inside the dialog, on the field.
await page.goto(C);
const opener = page.getByRole('button', { name: 'New project' });
await opener.click();
await dialog(page).getByLabel('Project name').fill('Collections');
await dialog(page).getByLabel('URL name').fill('Bad Slug');
await dialog(page).getByRole('button', { name: 'Create project' }).click();
await dialog(page).getByRole('alert').getByText('Fix the highlighted fields').waitFor();
check(
  'validation: field marked invalid in the dialog',
  (await dialog(page).getByLabel('URL name').getAttribute('aria-invalid')) === 'true',
);
check('validation: dialog stays open', await dialog(page).isVisible());
check(
  'validation: focus moves to the invalid field',
  await dialog(page)
    .getByLabel('URL name')
    .evaluate((el) => el === document.activeElement),
);
await shot(page, 'validation-error');

// 2. Keyboard: Escape closes the dialog and focus returns to the button that opened it.
await page.keyboard.press('Escape');
await dialog(page).waitFor({ state: 'hidden' });
check(
  'keyboard: focus returns to the trigger',
  await opener.evaluate((el) => el === document.activeElement),
);

// 3. Happy path: create an objective from a dialog; the dialog closes on its own.
await page.getByRole('button', { name: 'New department' }).click();
const slug = `ops-${Date.now().toString(36)}`;
await dialog(page).getByLabel('Department URL name').fill(slug);
await dialog(page).getByLabel('Department name').fill('Operations');
await dialog(page).getByRole('button', { name: 'Add department' }).click();
await page.getByText('Added department Operations.').waitFor();
await shot(page, 'toast-success');
await dialog(page).waitFor({ state: 'hidden' });
check('happy path: toast shown and dialog closed', true);
check(
  'happy path: the new department is listed',
  await page
    .getByRole('region', { name: /Departments/ })
    .getByText('Operations')
    .first()
    .isVisible(),
);

// 4. Destructive confirmation: Retire asks first; Cancel leaves the employee active.
await page.goto(`${C}/agents`);
await page.getByRole('button', { name: 'Edit Ghost' }).click();
await dialog(page)
  .getByRole('button', { name: /Retire Ghost/ })
  .click();
const alert = page.getByRole('alertdialog');
await alert.getByText('Retire this AI employee?').waitFor();
await page.waitForTimeout(400);
await shot(page, 'retire-confirm');
await alert.getByRole('button', { name: 'Cancel' }).click();
await alert.waitFor({ state: 'hidden' });
await page.reload();
const ghostRow = page.getByRole('row', { name: /Ghost/ });
check('confirm: Cancel keeps the employee active', await ghostRow.getByText('Active').isVisible());

// 5. Stale version: two people edit the company; the second sees the conflict, nothing is lost.
const other = await signIn('alice@alpha.test');
await other.goto(C);
await page.goto(C);
await page.getByRole('button', { name: 'Edit company' }).click();
await other.getByRole('button', { name: 'Edit company' }).click();
await dialog(other).getByLabel('Status').selectOption('paused');
await dialog(other).getByRole('button', { name: 'Save changes' }).click();
await other.getByText(/Saved as version/).waitFor();
await dialog(page).getByLabel('Company name').fill('Northwind Trading');
await dialog(page).getByRole('button', { name: 'Save changes' }).click();
await dialog(page).getByRole('alert').locator('p').waitFor();
check('conflict: the dialog stays open with an explanation', await dialog(page).isVisible());
check(
  'conflict: their version is shown',
  await dialog(page)
    .getByText(/Their version/)
    .isVisible(),
);
await shot(page, 'stale-version');
await page.keyboard.press('Escape');
// Put the company back so the script can run again.
await other.reload();
await other.getByRole('button', { name: 'Edit company' }).click();
await dialog(other).getByLabel('Status').selectOption('active');
await dialog(other).getByRole('button', { name: 'Save changes' }).click();
await other.getByText(/Saved as version/).waitFor();

// 6. Task decision from the card at the top of the page.
await page.goto(`${base}/t/${tenant}/task/${task}`);
const markReady = page.getByRole('button', { name: 'Mark ready' });
if (await markReady.isVisible()) {
  await markReady.click();
  await dialog(page).getByLabel('Reason').fill('Scope agreed.');
  await dialog(page).getByRole('button', { name: 'Mark ready' }).click();
  await page.getByText('The task is ready for work.').waitFor();
  await page.getByRole('button', { name: 'Start a run' }).waitFor();
  check('task: Mark ready confirms with a toast and offers Start a run', true);
} else check('task: already past proposed (rerun) — skipped', true);
await shot(page, 'task-ready');
await page.getByRole('button', { name: 'Cancel task' }).click();
check(
  'task: the cancel dialog offers Keep task',
  await dialog(page).getByRole('button', { name: 'Keep task' }).isVisible(),
);
await page.waitForTimeout(400);
await shot(page, 'task-cancel-dialog');
await dialog(page).getByRole('button', { name: 'Keep task' }).click();
await dialog(page).waitFor({ state: 'hidden' });
check(
  'title: the page is titled with the task',
  /refund|subject line|invoice/i.test(await page.title()),
  await page.title(),
);
await page.getByRole('link', { name: /History/ }).click();
await page.waitForURL(/tab=history/);
check(
  'tabs: History has its own URL',
  await page.getByRole('region', { name: 'History' }).isVisible(),
);

// 8. Command palette: Ctrl+K, type, Enter jumps to the place.
await page.goto(C);
await page.keyboard.press('Control+k');
const palette = page.getByRole('combobox', { name: 'Search or jump to' });
await palette.waitFor();
await page.getByRole('option', { name: /Invoicing/ }).waitFor();
await palette.fill('Invoicing');
await page.keyboard.press('Enter');
await page.waitForURL(/\/p\//);
check('palette: Ctrl+K, type, Enter opens the project', true, page.url());
await shot(page, 'palette-arrived');

// 9. Row preview: the task list stays; the drawer shows the task's summary.
await page
  .getByRole('button', { name: /^Preview / })
  .first()
  .click();
await dialog(page).getByRole('link', { name: 'Open full page' }).waitFor();
check('peek: task preview opens with a link to the full page', true);
await page.waitForTimeout(400);
await shot(page, 'peek-task');
await page.keyboard.press('Escape');

// 10. Sidebar collapse survives a reload.
await page.getByRole('button', { name: 'Hide sidebar' }).click();
await page.reload();
check(
  'sidebar: hidden after reload, Show sidebar offered',
  await page.getByRole('button', { name: 'Show sidebar' }).isVisible(),
);
await shot(page, 'sidebar-hidden');
await page.getByRole('button', { name: 'Show sidebar' }).click();

// 7. Read-only: an auditor sees no write controls.
const carol = await signIn('carol@alpha.test');
await carol.goto(`${C}/agents`);
check(
  'auditor: no Edit or New buttons',
  (await carol.getByRole('button', { name: /Edit|New/ }).count()) === 0,
);
await carol.goto(C);
check('auditor: read-only note on the company', await carol.getByText(/Read-only/).isVisible());
await carol.screenshot({ path: `${out}flow-auditor-company.png` });

await browser.close();
console.log(failed ? `${failed} check(s) FAILED` : 'all checks passed');
process.exit(failed ? 1 : 0);
