// Round 28 stream C screenshots. Read-only: no rows are created. The dev database has no knowledge
// receipts (only real worker runs write them), so the new My Work row and the task backlink cannot
// be shown with valid data; this checks the filter, the empty state and an unchanged task page.
import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';
import { client } from './api.mjs';
const T = '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4';
const OUT = '/Users/gvsrusa/PWA/ai-company-os/test-results-r28/C';
const call = await client(T);
const q = await call('GET', `/v1/tenants/${T}/work-queue?limit=100`);
const taskItem = q.body.items.find((i) => i.link.resource === 'task');
const results = { task: taskItem?.link.id ?? null };
for (const [name, opts] of [
  ['1440-light', { width: 1440, height: 900, dark: false }],
  ['375-dark', { width: 375, height: 812, dark: true }],
]) {
  const { page, close } = await open('alice@alpha.test', opts);
  try {
    await page.goto(`http://localhost:3000/t/${T}?kind=knowledge_correction`);
    await page.waitForSelector('text=Nothing matching these filters');
    results[`home-${name}`] = await shot(page, `${OUT}/home-knowledge-correction-${name}.png`);
    if (taskItem) {
      await page.goto(`http://localhost:3000/t/${T}/task/${taskItem.link.id}`);
      await page.waitForSelector('#criteria-h');
      results[`task-${name}`] = await shot(page, `${OUT}/task-${name}.png`);
      results[`task-${name}`].originShown = (await page.locator('#origin-h').count()) > 0;
    }
  } finally {
    await close();
  }
}
console.log(JSON.stringify(results, null, 2));
