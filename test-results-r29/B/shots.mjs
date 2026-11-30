import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';
const dir = '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/astra/B';
const url = 'http://localhost:3000/t/4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4/o/75455848-eb21-4061-bee4-b01a5cc6168f';
for (const [name, opts] of [['plan-launch-1440-light', { width: 1440, height: 900 }], ['plan-launch-375-dark', { width: 375, height: 800, dark: true }]]) {
  const { page, close } = await open('alice@alpha.test', opts);
  try {
    await page.goto(url, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Authorize execution' }).click();
    await page.waitForTimeout(2500);
    const n = await page.locator('input[name^="repositoryChangeRequired:"]').count();
    const el = page.locator('input[name^="repositoryChangeRequired:"]').first();
    if (n) await el.scrollIntoViewIfNeeded();
    const r = await shot(page, `${dir}/${name}.png`);
    if (n) { await el.check(); await page.waitForTimeout(300); console.log('checked', await el.isChecked()); }
    console.log(name, 'boxes', n, JSON.stringify(r));
  } finally { await close(); }
}
