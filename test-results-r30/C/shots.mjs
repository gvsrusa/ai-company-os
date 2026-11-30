// Round 30 stream C: the repository-free Next task. Inserts one valid Next task choice for the
// dev Commerce project (which had none) and deletes it in finally; nothing else is written.
import { createRequire } from 'node:module';
import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';
const req = createRequire('/Users/gvsrusa/PWA/ai-company-os/package.json');
const pg = req('pg');
const T = '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4';
const C = 'ad44e648-19bf-4822-83b2-1f88e0a228fb';
const P = '596c5fd8-5d1f-4163-9a70-f6886169218a';
const TASK = 'ff248244-f7b1-4984-b955-a934245d11ef';
const ALICE = '809e046d-1d16-44ac-b873-6d0b0330797d';
const OUT = '/Users/gvsrusa/PWA/ai-company-os/test-results-r30/C';
const db = new pg.Client({ connectionString: 'postgres://postgres:dev-only-postgres@127.0.0.1:55432/aicos' });
await db.connect();
const results = {};
const before = (await db.query(
  `SELECT (SELECT count(*)::int FROM agent_runs) runs, (SELECT count(*)::int FROM task_run_intents) intents,
          (SELECT count(*)::int FROM model_spend_reservations) res, (SELECT count(*)::int FROM pool_jobs) jobs`)).rows[0];
// Choice rows cannot be deleted (immutable_row); the project had none, so it is set here and
// cleared in finally, as the panel's Clear would (task_id null).
const had = (await db.query('SELECT task_id FROM project_next_tasks WHERE project_id = $1', [P])).rows[0];
if (had && had.task_id !== TASK && had.task_id !== null) throw new Error('the project has another Next task; not touching it');
try {
  if (!had)
    await db.query(
      `INSERT INTO project_next_tasks (tenant_id, company_id, project_id, task_id, updated_by) VALUES ($1,$2,$3,$4,$5)`,
      [T, C, P, TASK, ALICE],
    );
  else if (had.task_id === null)
    await db.query('UPDATE project_next_tasks SET task_id = $2, updated_by = $3 WHERE project_id = $1', [P, TASK, ALICE]);
  for (const [name, opts] of [
    ['1440-light', { width: 1440, height: 900, dark: false }],
    ['375-dark', { width: 375, height: 812, dark: true }],
  ]) {
    const { page, close } = await open('alice@alpha.test', opts);
    try {
      await page.goto(`http://localhost:3000/t/${T}/p/${P}?tab=tasks#next-task-h`);
      await page.waitForSelector('#next-task-h');
      results[`offer-${name}`] = await shot(page, `${OUT}/next-task-offer-${name}.png`);
      results[`offer-${name}`].text = await page.locator('section:has(#next-task-h)').first().innerText().catch(() => null);
      await page.getByRole('link', { name: 'Find an employee for this task' }).first().click();
      await page.waitForURL(/nextFind=employee/);
      await page.waitForSelector('#next-task-h');
      results[`found-${name}`] = await shot(page, `${OUT}/next-task-found-${name}.png`);
      results[`found-${name}`].text = await page.locator('section:has(#next-task-h)').first().innerText().catch(() => null);
      await page.goto(`http://localhost:3000/t/${T}?setup=${P}#first-deliverable-h`);
      await page.waitForLoadState('networkidle');
      results[`home-${name}`] = await shot(page, `${OUT}/home-${name}.png`);
      results[`home-${name}`].offer = await page.getByRole('link', { name: /Find an employee for this task/ }).count();
    } catch (e) {
      results[`error-${name}`] = String(e).slice(0, 500);
    } finally {
      await close();
    }
  }
} finally {
  await db.query('UPDATE project_next_tasks SET task_id = NULL, updated_by = $2 WHERE project_id = $1', [P, ALICE]);
  const after = (await db.query(
    `SELECT (SELECT count(*)::int FROM agent_runs) runs, (SELECT count(*)::int FROM task_run_intents) intents,
            (SELECT count(*)::int FROM model_spend_reservations) res, (SELECT count(*)::int FROM pool_jobs) jobs`)).rows[0];
  results.sideEffects = { before, after };
  await db.end();
}
console.log(JSON.stringify(results, null, 2));
