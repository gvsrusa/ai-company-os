// Round 29 stream A: the run finder's two new "Stopped because" causes (palette Runs mode).
// Read only: no dev rows are written.
import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';
const OUT = '/Users/gvsrusa/PWA/ai-company-os/test-results-r29/A';
const T = '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4';
for (const cause of ['repositoryChangeMissing', 'publicationWithheld'])
  for (const [w, hgt, dark, name] of [[1440, 900, false, 'light-1440'], [375, 812, true, 'dark-375']]) {
    const { page, close } = await open('alice@alpha.test', { width: w, height: hgt, dark });
    try {
      await page.goto(`http://localhost:3000/t/${T}`);
      await page.waitForLoadState('networkidle');
      await page.keyboard.press('Control+k');
      await page.getByRole('button', { name: 'Runs', exact: true }).click();
      await page.getByLabel('Stopped because').selectOption(cause);
      await page.waitForTimeout(1500);
      const r = await shot(page, `${OUT}/finder-${cause}-${name}.png`);
      const sel = await page.getByLabel('Stopped because').evaluate((e) => e.options[e.selectedIndex].text);
      const dialog = await page.getByRole('dialog').innerText().catch(() => '');
      console.log(cause, name, '| selected:', sel, '|', JSON.stringify(r), '|', dialog.replace(/\s+/g, ' ').slice(0, 300));
    } finally {
      await close();
    }
  }
