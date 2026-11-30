// Round 30 stream B: the task page Renew form. Inserts one valid active run intent on a dev task
// that waits on open work (it had none), renews it through the UI, and cancels every intent of
// that task in finally (task_run_intents rows cannot be deleted; nothing else is written).
import { createRequire } from 'node:module';
import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';
const req = createRequire('/Users/gvsrusa/PWA/ai-company-os/package.json');
const pg = req('pg');
const T = '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4';
const C = 'ad44e648-19bf-4822-83b2-1f88e0a228fb';
const TASK = 'ca2dbdc2-8e7e-49f1-9a5a-6219e9fb526a';
const REX = process.env.AGENT ?? '5d61c656-af4e-4bb8-8328-9abf4ffa7001';
const OUT = '/Users/gvsrusa/PWA/ai-company-os/test-results-r30/B';
const db = new pg.Client({ connectionString: 'postgres://postgres:dev-only-postgres@127.0.0.1:55432/aicos' });
await db.connect();
const results = {};
const alice = (await db.query(`SELECT user_id FROM memberships WHERE tenant_id = $1 AND role = 'owner' LIMIT 1`, [T])).rows[0]?.user_id;
const before = (await db.query(`SELECT count(*)::int n FROM task_run_intents WHERE task_id = $1 AND state = 'active'`, [TASK])).rows[0].n;
if (before !== 0) throw new Error('the task has an active intent; not touching it');
try {
  const v = (await db.query('SELECT version FROM tasks WHERE id = $1', [TASK])).rows[0].version;
  await db.query(
    `INSERT INTO task_run_intents (tenant_id, company_id, task_id, agent_id, task_version, expires_at, created_by)
     VALUES ($1,$2,$3,$4,$5, now() + interval '2 days', $6)`,
    [T, C, TASK, REX, v, alice],
  );
  for (const [name, opts] of [
    ['1440-light', { width: 1440, height: 900, dark: false }],
    ['375-dark', { width: 375, height: 812, dark: true }],
  ]) {
    const { page, close } = await open('alice@alpha.test', opts);
    try {
      await page.goto(`http://localhost:3000/t/${T}/task/${TASK}`);
      await page.waitForSelector('#intent-h');
      results[`task-${name}`] = await shot(page, `${OUT}/task-intent-${name}.png`);
      await page.getByRole('button', { name: 'Renew', exact: true }).click();
      await page.waitForSelector('#run-intent-renew-expiresInDays');
      results[`renew-${name}`] = await shot(page, `${OUT}/renew-dialog-${name}.png`);
      results[`renew-${name}`].text = await page.getByRole('dialog').innerText();
      if (name === '1440-light') {
        await page.getByRole('button', { name: 'Renew authorization' }).click();
        await page.waitForTimeout(2500);
        results.submitted = await shot(page, `${OUT}/renew-done-${name}.png`);
        results.submitted.text = await page.getByRole('dialog').innerText().catch(() => null);
      }
    } finally {
      await close();
    }
  }
  results.intents = (await db.query(
    'SELECT state, expires_at, test_repair, publish_only_if_green, repository_change_required FROM task_run_intents WHERE task_id = $1 ORDER BY created_at', [TASK])).rows;
} finally {
  await db.query(`UPDATE task_run_intents SET state = 'cancelled', cancelled_at = now(), cancelled_by = $2 WHERE task_id = $1 AND state = 'active'`, [TASK, alice]);
  results.after = (await db.query('SELECT state FROM task_run_intents WHERE task_id = $1', [TASK])).rows;
  await db.end();
}
console.log(JSON.stringify(results, null, 1));
