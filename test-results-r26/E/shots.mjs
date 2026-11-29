import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';
const T = '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4';
const C = 'ad44e648-19bf-4822-83b2-1f88e0a228fb';
const K = '25897f39-510d-431c-826a-bb475110a5a9';
const dir = '/Users/gvsrusa/PWA/ai-company-os/test-results-r26/E';
for (const [w, h, dark, tag] of [[1440, 900, false, '1440-light'], [375, 812, true, '375-dark']]) {
  const { page, close } = await open('alice@alpha.test', { width: w, height: h, dark });
  try {
    await page.goto(`http://localhost:3000/t/${T}/c/${C}/knowledge/${K}`);
    await page.waitForSelector('#revisit-h', { timeout: 20000 });
    const text = await page.locator('section:has(#revisit-h), [aria-labelledby="revisit-h"]').first().innerText().catch(() => '');
    console.log(tag, 'knowledge', JSON.stringify(await shot(page, `${dir}/knowledge-revisit-${tag}.png`)), JSON.stringify(text.slice(0, 400)));
    await page.goto(`http://localhost:3000/t/${T}`);
    await page.waitForTimeout(1500);
    await page.keyboard.press('Control+k');
    await page.waitForSelector('[data-slot="palette-input"]', { timeout: 10000 });
    await page.getByRole('button', { name: 'Files written' }).click();
    await page.getByLabel('Last operation').selectOption('deleted');
    await page.fill('[data-slot="palette-input"]', 'src/legacy/module.ts');
    await page.waitForTimeout(1500);
    console.log(tag, 'palette', JSON.stringify(await shot(page, `${dir}/palette-deleted-last-${tag}.png`)));
  } finally {
    await close();
  }
}
