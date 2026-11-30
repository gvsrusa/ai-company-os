// Round 29 stream D: read-only render check (no rows written). The dev database has no project
// before its first coding run with an open coding task, so the followed / blocked / partial
// Next task states cannot be shown with valid existing data.
import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';
const T = '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4';
const P = '596c5fd8-5d1f-4163-9a70-f6886169218a';
const OUT = '/Users/gvsrusa/PWA/ai-company-os/test-results-r29/D';
const results = {};
for (const [name, opts] of [
  ['1440-light', { width: 1440, height: 900, dark: false }],
  ['375-dark', { width: 375, height: 812, dark: true }],
]) {
  const { page, close } = await open('alice@alpha.test', opts);
  try {
    await page.goto(`http://localhost:3000/t/${T}/p/${P}?tab=tasks&nextCursor=forged`);
    await page.waitForSelector('#next-task-h');
    results[`project-${name}`] = await shot(page, `${OUT}/project-tasks-${name}.png`);
    await page.goto(`http://localhost:3000/t/${T}/p/${P}?tab=tasks&setupScan=all`);
    await page.waitForSelector('#next-task-h');
    results[`project-scan-all-${name}`] = { ok: true };
    await page.goto(`http://localhost:3000/t/${T}`);
    await page.waitForLoadState('networkidle');
    results[`home-${name}`] = await shot(page, `${OUT}/home-${name}.png`);
  } finally {
    await close();
  }
}
console.log(JSON.stringify(results, null, 2));
