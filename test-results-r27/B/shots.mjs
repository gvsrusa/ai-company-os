import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';
const T = '3fe53c59-8d75-44af-802d-664608943b0b', TASK = '5fa9853c-90b3-4ab6-85e6-d0a971f13641';
const RUN = '00000000-0000-4000-8000-000000000b27';
const out = '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/astra/B';
const url = `http://localhost:3000/t/${T}/task/${TASK}?from=${RUN}&seq=9&digest=sha256:${'0'.repeat(64)}#start-from-files`;
for (const [w, h, dark, tag] of [[1440, 900, false, '1440-light'], [375, 812, true, '375-dark']]) {
  const { page, close } = await open('alice@alpha.test', { width: w, height: h, dark });
  await page.goto(url);
  await page.locator('h1').first().waitFor();
  const alert = await page.locator('#start-from-files[role=alert]').innerText().catch((e) => `missing: ${e.message.slice(0, 80)}`);
  const dialog = await page.locator('[role=dialog]').count();
  console.log(tag, 'notice:', JSON.stringify(alert), 'open dialogs:', dialog);
  console.log(tag, 'task', JSON.stringify(await shot(page, `${out}/task-pin-refused-${tag}.png`)));
  await page.goto(`http://localhost:3000/t/${T}`);
  await page.locator('h1').first().waitFor();
  console.log(tag, 'home', JSON.stringify(await shot(page, `${out}/home-${tag}.png`)));
  await close();
}
