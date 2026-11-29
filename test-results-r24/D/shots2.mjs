import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';
const OUT = '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/astra/D';
const T = '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4';
for (const [w, hgt, dark, name] of [[1440, 900, false, 'light-1440'], [375, 812, true, 'dark-375']]) {
  const { page, close } = await open('alice@alpha.test', { width: w, height: hgt, dark });
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text().slice(0, 200)));
  await page.goto(`http://localhost:3000/t/${T}`);
  await page.waitForLoadState('networkidle');
  await page.keyboard.press('Control+k');
  await page.getByRole('button', { name: 'Runs', exact: true }).click();
  await page.getByLabel('Stopped because').selectOption('unavailable');
  await page.waitForTimeout(1500);
  await shot(page, `${OUT}/finder-unavailable-${name}.png`);
  await page.getByRole('option', { name: /Run of/ }).first().click();
  await page.waitForURL(/\/run\//);
  await page.waitForLoadState('networkidle');
  console.log(name, page.url());
  const r = await shot(page, `${OUT}/run-from-finder-${name}.png`);
  console.log(name, JSON.stringify(r), JSON.stringify(errors.slice(0, 3)));
  await close();
}
