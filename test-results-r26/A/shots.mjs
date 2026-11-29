import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';
const T = '3258d98a-8581-48fb-9752-a798929c3315', RUN = '3236526f-ac4a-458c-8595-9c0d261b9efb';
const out = '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/astra/A';
for (const [w, h, dark, tag] of [[1440, 900, false, '1440-light'], [375, 812, true, '375-dark']]) {
  const { page, close } = await open('alice@alpha.test', { width: w, height: h, dark });
  await page.goto(`http://localhost:3000/t/${T}/run/${RUN}`);
  await page.locator('h1').first().waitFor();
  const facts = await page.locator('dt', { hasText: /^Publication$/ }).locator('xpath=following-sibling::dd[1]').innerText().catch((e) => `missing: ${e.message.slice(0, 80)}`);
  console.log(tag, 'publication fact:', facts);
  console.log(tag, 'run', JSON.stringify(await shot(page, `${out}/run-publication-fact-${tag}.png`)));
  await close();
}
