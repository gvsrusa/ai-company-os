// Round 25 stream C screenshots. Inserts deletable dev rows only (a task and agent_runs rows,
// no immutable event/artifact/receipt rows) and removes them in finally.
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';
const req = createRequire('/Users/gvsrusa/PWA/ai-company-os/package.json');
const pg = req('pg');
const OUT = '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/astra/C';
const T = '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4';
const C = 'ad44e648-19bf-4822-83b2-1f88e0a228fb';
const P = '596c5fd8-5d1f-4163-9a70-f6886169218a';
const REPO = '933acb28-5576-4ebb-8a6c-fdb84990d8ef';
const AGENT = '0b3458fd-f972-435a-b84a-9a83876b2bc1';
const USER = '809e046d-1d16-44ac-b873-6d0b0330797d';
const su = new pg.Client({ connectionString: 'postgres://postgres:dev-only-postgres@127.0.0.1:55432/aicos' });
await su.connect();
const tasks = [];
const runs = [];
async function task(title, state, by = USER) {
  const { rows } = await su.query(
    `INSERT INTO tasks (tenant_id, company_id, project_id, title, description, acceptance_criteria, state, created_by, repository_id)
     VALUES ($1,$2,$3,$4,'Round refund totals to cents.', '["Totals match the ledger"]'::jsonb, $5, $6, $7) RETURNING id`,
    [T, C, P, title, state, by, REPO],
  );
  tasks.push(rows[0].id);
  return rows[0].id;
}
async function run(taskId, minutesAgo, state, outcome) {
  const { rows } = await su.query(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, created_at, started_at, ended_at)
     VALUES ($1,$2,$3,$4,$5,1,$6,'ollama','qwen3:4b','x',$7,
       '{"maxSteps":3,"maxToolCalls":10,"maxTotalTokens":1000,"maxDurationSeconds":60}','{workspace_write}',
       $8,$9,$10, now() - make_interval(mins => $11), now() - make_interval(mins => $11), now() - make_interval(mins => $11) + interval '1 minute')
     RETURNING id`,
    [T, C, P, taskId, AGENT, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, USER, state, outcome, minutesAgo],
  );
  runs.push(rows[0].id);
  return rows[0].id;
}
try {
  const ready = await task('Round refund totals (attempt chooser check)', 'ready');
  for (const m of [90, 60, 30]) await run(ready, m, 'failed', 'failed');
  const review = await task('Reconcile refund totals (knowledge notice check)', 'in_review', 'ae34d4f7-9953-45dd-977f-a717896ddbba');
  await run(review, 20, 'succeeded', 'completed_unverified');
  for (const [w, hgt, dark, name] of [[1440, 900, false, 'light-1440'], [375, 812, true, 'dark-375']]) {
    const { page, close } = await open('alice@alpha.test', { width: w, height: hgt, dark });
    try {
      await page.goto(`http://localhost:3000/t/${T}/task/${ready}`);
      await page.waitForLoadState('networkidle');
      await page.getByRole('button', { name: 'Start a run' }).first().click();
      await page.getByRole('button', { name: 'Choose an earlier attempt' }).click();
      await page.getByText('This run has not ended yet.').first().waitFor({ timeout: 15000 });
      const r1 = await shot(page, `${OUT}/attempts-${name}.png`);
      console.log('attempts', name, JSON.stringify(r1));
      await page.goto(`http://localhost:3000/t/${T}/task/${review}`);
      await page.waitForLoadState('networkidle');
      const r2a = await shot(page, `${OUT}/review-page-${name}.png`);
      console.log('review page', name, JSON.stringify(r2a));
      await page.getByRole('button', { name: 'Accept work' }).first().click();
      await page.locator('[data-knowledge-state="read"]').first().waitFor({ timeout: 15000 });
      const txt = await page.locator('[data-knowledge-for]').first().innerText();
      const r2 = await shot(page, `${OUT}/accept-knowledge-${name}.png`);
      console.log('accept', name, JSON.stringify(r2), JSON.stringify(txt));
    } finally {
      await close();
    }
  }
} finally {
  for (const r of runs) await su.query('DELETE FROM agent_runs WHERE id = $1', [r]).catch((e) => console.error('cleanup run', r, e.message));
  for (const t of tasks) await su.query('DELETE FROM tasks WHERE id = $1', [t]).catch((e) => console.error('cleanup task', t, e.message));
  await su.end();
}
