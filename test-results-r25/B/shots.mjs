import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';
const T = '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4', CO = 'ad44e648-19bf-4822-83b2-1f88e0a228fb';
const out = '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/astra/B';
for (const [w, h, dark, tag] of [[1440, 900, false, '1440-light'], [375, 812, true, '375-dark']]) {
  const { page, close } = await open('alice@alpha.test', { width: w, height: h, dark });
  await page.goto(`http://localhost:3000/t/${T}/c/${CO}/portfolio`);
  console.log(tag, 'portfolio', JSON.stringify(await shot(page, `${out}/portfolio-${tag}.png`)));
  await page.getByRole('link', { name: 'Find runnable blockers' }).click();
  await page.waitForURL(/blockers=1/);
  await page.locator('#runnable-blockers-h').waitFor();
  console.log(tag, 'section', (await page.locator('[aria-labelledby="runnable-blockers-h"]').innerText()).replace(/\s+/g, ' '));
  console.log(tag, 'blockers', JSON.stringify(await shot(page, `${out}/runnable-blockers-${tag}.png`)));
  await close();
}
