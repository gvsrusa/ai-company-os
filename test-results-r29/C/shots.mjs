// Round 29 stream C screenshots, read-only. The dev database has no task in review (a failed task
// cannot be moved there: task_state_guard) and no knowledge receipts (only real worker runs write
// them, and they are immutable), so the Accept form's refreshed-knowledge state cannot be shown
// with valid dev data; the integration tests cover it. Shown: Home with the browser-notification
// panel opened (the new opt-in kind renders only where this browser supports push).
import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';
const T = '3fe53c59-8d75-44af-802d-664608943b0b';
const OUT = '/Users/gvsrusa/PWA/ai-company-os/test-results-r29/C';
const results = {};
for (const [name, opts] of [
  ['1440-light', { width: 1440, height: 900, dark: false }],
  ['375-dark', { width: 375, height: 812, dark: true }],
]) {
  const { page, close } = await open('alice@alpha.test', opts);
  try {
    await page.goto(`http://localhost:3000/t/${T}`);
    await page.getByText('Notify me in this browser').first().click();
    await page.waitForTimeout(1500);
    results[`labelShown-${name}`] = (await page.getByText('reopened by a knowledge correction').count()) > 0;
    results[`home-${name}`] = await shot(page, `${OUT}/home-push-optin-${name}.png`);
  } finally {
    await close();
  }
}
console.log(JSON.stringify(results, null, 2));
