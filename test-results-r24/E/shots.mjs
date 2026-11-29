import { open, shot } from '/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/flowkit.mjs';
const T='3fe53c59-8d75-44af-802d-664608943b0b', APP='5088293a-cf04-441a-a7af-4a1e280a8ef9', LOCAL='994738da-7650-40fc-b10d-5e5889732db0', GH='fb64f83d-2006-4c53-a7de-c74a8de63e40', CO='6798740c-7935-4b98-9c8e-d145f31fb31e';
const out='/private/tmp/claude-501/-Users-gvsrusa-PWA-ai-company-os/f3e65c08-dc81-4900-af54-3f0da3601483/scratchpad/astra/E';
for (const [w,h,dark,tag] of [[1440,900,false,'1440-light'],[375,812,true,'375-dark']]) {
  const { page, close } = await open('alice@alpha.test',{width:w,height:h,dark});
  await page.goto(`http://localhost:3000/t/${T}/a/${APP}?tab=repositories&repo=${LOCAL}#repo-${LOCAL}`);
  console.log(tag,'app-local', JSON.stringify(await shot(page, `${out}/app-repo-local-${tag}.png`)));
  console.log(tag, 'buttons', await page.locator('#repos-h').locator('..').locator('..').getByRole('button').allInnerTexts().catch(()=>[]), await page.locator('a', {hasText:'Connect GitHub'}).count());
  await page.goto(`http://localhost:3000/t/${T}/c/${CO}/integrations?application=${APP}&repository=${GH}#conns-h`);
  console.log(tag,'integrations-back', JSON.stringify(await shot(page, `${out}/integrations-back-${tag}.png`)));
  await close();
}
