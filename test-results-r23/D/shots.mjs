// Stream D (round 23) screenshots: the project-bound application registration form, and an
// issue sync conflict in My Work and on the task. The conflict needs a tracker link and an open
// conflict on an existing task; both are inserted as superuser in valid shapes and removed in
// finally (the link's no-delete trigger is bypassed with session_replication_role = replica).
import { createRequire } from 'node:module';
import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';
const req = createRequire('/Users/gvsrusa/PWA/ai-company-os/package.json');
const pg = req('pg');
const OUT = '/Users/gvsrusa/PWA/ai-company-os/test-results-r23/D';
const T = '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4';
const C = 'ad44e648-19bf-4822-83b2-1f88e0a228fb';
const P = '596c5fd8-5d1f-4163-9a70-f6886169218a';
const CT = '9ba1c0ee-f1ba-4129-8e51-f8d2b9d10ec4';
const CC = 'c80d989b-10cf-442f-9715-056fbc0ba5e9';
const TASK = 'c433a6d0-a5d4-4013-8bec-f51307b52c67';
const REPO = 'f1afc56d-054e-4d11-9a9d-1cdb5bfd1d39';
const ALICE = '809e046d-1d16-44ac-b873-6d0b0330797d';
const results = {};
const db = new pg.Client('postgres://postgres:dev-only-postgres@127.0.0.1:55432/aicos');
await db.connect();
let linkId = null;
let conflictId = null;
const views = [
  ['1440-light', { width: 1440, height: 900, dark: false }],
  ['375-dark', { width: 375, height: 800, dark: true }],
];
try {
  const before = (await db.query(`SELECT count(*)::int n FROM applications`)).rows[0].n;
  for (const [name, o] of views) {
    const { page, close } = await open('alice@alpha.test', o);
    try {
      await page.goto(`http://localhost:3000/t/${T}/c/${C}/portfolio/register?project=${P}`);
      await page.waitForSelector('text=Register application');
      results[`register-${name}`] = await shot(page, `${OUT}/register-${name}.png`);
    } finally {
      await close();
    }
  }
  results.applicationsCreatedByOpening =
    (await db.query(`SELECT count(*)::int n FROM applications`)).rows[0].n - before;

  linkId = (
    await db.query(
      `INSERT INTO tracker_links (tenant_id, company_id, task_id, provider, repository_id, issue_number, issue_url, created_by, last_synced_at, last_sync_status)
       VALUES ($1,$2,$3,'github_issues',$4,9001,'https://github.com/acme/orders/issues/9001',$5, now(), 'conflict') RETURNING id`,
      [CT, CC, TASK, REPO, ALICE],
    )
  ).rows[0].id;
  conflictId = (
    await db.query(
      `INSERT INTO tracker_conflicts (tenant_id, company_id, link_id, task_id, reason, local_snapshot, external_snapshot, detected_by, detected_at)
       VALUES ($1,$2,$3,$4,'task_closed',$5,$6,$7, now() - interval '3 hours') RETURNING id`,
      [
        CT,
        CC,
        linkId,
        TASK,
        JSON.stringify({ title: 'Export orders as CSV with totals', body: 'Totals per order.', state: 'cancelled', version: 1 }),
        JSON.stringify({ title: 'Export orders as CSV (reopened)', body: 'Please reopen this.', state: 'open', updatedAt: new Date().toISOString() }),
        ALICE,
      ],
    )
  ).rows[0].id;
  for (const [name, o] of views) {
    const { page, close } = await open('alice@alpha.test', o);
    try {
      await page.goto(`http://localhost:3000/t/${CT}?kind=tracker_conflict`);
      await page.waitForSelector('text=Compare and resolve');
      results[`queue-${name}`] = await shot(page, `${OUT}/queue-${name}.png`);
      await page.getByRole('link', { name: /Compare and resolve/ }).click();
      await page.waitForSelector(`#conflict-${conflictId}`);
      results[`task-${name}`] = { url: page.url(), ...(await shot(page, `${OUT}/task-${name}.png`)) };
    } finally {
      await close();
    }
  }
} finally {
  await db.query(`SET session_replication_role = replica`);
  if (conflictId) await db.query(`DELETE FROM tracker_conflicts WHERE id = $1`, [conflictId]);
  if (linkId) await db.query(`DELETE FROM tracker_links WHERE id = $1`, [linkId]);
  await db.query(`SET session_replication_role = DEFAULT`);
  const left = await db.query(`SELECT count(*)::int n FROM tracker_links WHERE issue_number = 9001`);
  results.restored = left.rows[0].n === 0;
  await db.end();
}
console.log(JSON.stringify(results, null, 2));
