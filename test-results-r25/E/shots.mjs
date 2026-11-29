import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';
const OUT = '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/astra/E';
const T = process.argv[3] ?? '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4';
const result = process.argv[2] ?? 'failed';
for (const [w, hgt, dark, name] of [[1440, 900, false, 'light-1440'], [375, 812, true, 'dark-375']]) {
  const { page, close } = await open('alice@alpha.test', { width: w, height: hgt, dark });
  await page.goto(`http://localhost:3000/t/${T}`);
  await page.waitForLoadState('networkidle');
  await page.keyboard.press('Control+k');
  await page.getByRole('button', { name: 'Runs', exact: true }).click();
  await page.getByLabel('Final test result').selectOption(result);
  await page.waitForTimeout(2500);
  const r = await shot(page, `${OUT}/finder-test-${result}-${name}.png`);
  const opts = await page.getByRole('option').allTextContents();
  console.log(name, JSON.stringify(r), opts.length, JSON.stringify(opts.slice(0, 3)));
  await close();
}
