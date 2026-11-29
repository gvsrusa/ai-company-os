import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';
const req = createRequire('/Users/gvsrusa/PWA/ai-company-os/apps/api/package.json');
const pg = req('pg');
const T = '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4';
const C = 'ad44e648-19bf-4822-83b2-1f88e0a228fb';
const RUN = '30df72ca-cf4a-4535-8f51-18dfa094574b';
const DIR = '/Users/gvsrusa/PWA/ai-company-os/test-results-r23/C/shots';
const BASE = 'd'.repeat(40);
const P = 'src/billing/rounding.ts';
const V1 = 'export function roundCents(n) {\n  return Math.round(n);\n}\n\nexport const UNIT = 1;\n';
const V2 = 'export function roundCents(n) {\n  // Round half away from zero, to cents.\n  return Math.sign(n) * Math.round(Math.abs(n) * 100) / 100;\n}\n\nexport const UNIT = 1;\n';
const TEST = "import { roundCents } from '../src/billing/rounding.js';\n// <b>not markup</b>\n";
const sha = (s) => `sha256:${createHash('sha256').update(s).digest('hex')}`;
const rev = (files) => {
  const h = createHash('sha256');
  h.update(`base ${BASE}\n`);
  for (const p of Object.keys(files).sort()) h.update(`${p}\0${sha(files[p]).slice(7)}\n`);
  return `sha256:${h.digest('hex')}`;
};
const db = new pg.Client({ connectionString: process.env.SU_URL });
await db.connect();
const arts = [];
const results = {};
try {
  await db.query(`SET session_replication_role = replica`);
  const art = async (content) => {
    const b = Buffer.from(content);
    const id = (await db.query(`INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
      VALUES ($1,$2,'file_content','text/plain; charset=utf-8',$3,$4,$5,$6) RETURNING id`, [T, C, sha(content), b.length, b, RUN])).rows[0].id;
    arts.push(id);
    return id;
  };
  const ev = (seq, type, payload) => db.query(`INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,$4,$5,$6)`, [T, C, RUN, seq, type, JSON.stringify(payload)]);
  const write = async (seq, tool, path, content) => ev(seq, 'TOOL_SUCCEEDED', { tool, path, artifactId: await art(content), sha256: sha(content), bytes: Buffer.byteLength(content) });
  await ev(11, 'WORKSPACE_PREPARED', { baseSha: BASE, branch: 'aicos/run-demo' });
  await write(12, 'workspace_write', P, V1);
  await ev(13, 'SANDBOX_EXECUTED', { purpose: 'pre-publish verification', revision: rev({ [P]: V1 }), report: { outcome: 'failed', tests: 4, failed: 2 } });
  await ev(14, 'TOOL_FAILED', { tool: 'workspace_edit', path: P, code: 'no_match' });
  await write(15, 'workspace_edit', P, V2);
  await write(16, 'workspace_write', 'test/rounding.test.js', TEST);
  await ev(17, 'SANDBOX_EXECUTED', { purpose: 'pre-publish verification', revision: rev({ [P]: V2, 'test/rounding.test.js': TEST }), report: { outcome: 'passed', tests: 4, failed: 0 } });
  await db.query(`SET session_replication_role = origin`);

  const pages = {
    inspector: `http://localhost:3000/t/${T}/run/${RUN}#files-h`,
    compare: `http://localhost:3000/t/${T}/run/${RUN}/compare?path=${encodeURIComponent(P)}&seq=15&upTo=17`,
    first: `http://localhost:3000/t/${T}/run/${RUN}/compare?path=${encodeURIComponent(P)}&seq=12&upTo=17`,
    missing: `http://localhost:3000/t/${T}/run/${RUN}/compare?path=${encodeURIComponent(P)}&seq=14&upTo=17`,
  };
  for (const [vw, dark, tag] of [[{ width: 1440, height: 900 }, false, '1440-light'], [{ width: 375, height: 812 }, true, '375-dark']]) {
    const { page, close } = await open('alice@alpha.test', { ...vw, dark });
    try {
      for (const [name, url] of Object.entries(pages)) {
        await page.goto(url);
        await page.waitForLoadState('networkidle');
        results[`${name}-${tag}`] = await shot(page, `${DIR}/${name}-${tag}.png`);
      }
      // Palette: Files written mode.
      await page.goto(`http://localhost:3000/t/${T}`);
      await page.waitForLoadState('networkidle');
      await page.keyboard.press('Control+k');
      await page.getByRole('button', { name: 'Files written' }).click();
      await page.keyboard.type('rounding.ts');
      await page.getByText('Files written', { exact: true }).last().waitFor({ timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(1200);
      results[`palette-${tag}`] = await shot(page, `${DIR}/palette-${tag}.png`);
      const hrefCheck = await page.locator('[role="option"]').first().textContent().catch(() => null);
      results[`palette-${tag}`].firstOption = hrefCheck;
    } finally {
      await close();
    }
  }
} finally {
  await db.query(`SET session_replication_role = replica`);
  await db.query(`DELETE FROM run_events WHERE tenant_id=$1 AND run_id=$2 AND seq BETWEEN 11 AND 17`, [T, RUN]);
  if (arts.length) await db.query(`DELETE FROM artifacts WHERE tenant_id=$1 AND id = ANY($2::uuid[])`, [T, arts]);
  await db.query(`SET session_replication_role = origin`);
  const left = (await db.query(`SELECT count(*)::int n FROM run_events WHERE run_id=$1`, [RUN])).rows[0].n;
  console.log('restored; events now', left);
  await db.end();
}
console.log(JSON.stringify(results, null, 1));
