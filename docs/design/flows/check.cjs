// Renders one flow's seven screens at 1440 and 390 px, saves screenshots, reports sideways overflow.
// Usage (repo root): PW=$PWD/node_modules/.pnpm/playwright@1.64.1/node_modules/playwright node docs/design/flows/check.cjs f01-tabs
const { chromium } = require(process.env.PW || 'playwright');
const path = require('path');
const fs = require('fs');
const flow = process.argv[2];
if (!flow) throw new Error('usage: check.cjs <flow-folder>');
const dir = path.join(__dirname, flow);
const screens = ['overview', 'team', 'agent', 'work', 'task', 'run', 'approvals'];
(async () => {
  fs.mkdirSync(path.join(dir, 'shots'), { recursive: true });
  const b = await chromium.launch();
  let problems = 0;
  for (const s of screens) {
    const file = path.join(dir, `${s}.html`);
    if (!fs.existsSync(file)) {
      console.log(`MISSING ${s}.html`);
      problems++;
      continue;
    }
    for (const [w, h] of [
      [1440, 900],
      [390, 844],
    ]) {
      const p = await b.newPage({ viewport: { width: w, height: h } });
      const errs = [];
      p.on('pageerror', (e) => errs.push(e.message));
      await p.goto('file://' + file);
      await p.waitForTimeout(600);
      const over = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      // Capture with the window as tall as the page, so bars fixed to the bottom sit at the bottom
      // of the image (a full-page capture draws them at the first viewport's edge instead).
      const tall = await p.evaluate(() =>
        Math.max(document.documentElement.scrollHeight, document.body.scrollHeight),
      );
      if (tall > h) {
        await p.setViewportSize({ width: w, height: Math.min(tall, 6000) });
        await p.waitForTimeout(400);
      }
      if (over > 0) {
        console.log(`OVERFLOW ${s} @${w}: ${over}px`);
        problems++;
      }
      for (const e of errs) {
        console.log(`JS ERROR ${s} @${w}: ${e}`);
        problems++;
      }
      await p.screenshot({ path: path.join(dir, 'shots', `${s}-${w}.png`), fullPage: false });
      await p.close();
    }
  }
  await b.close();
  console.log(problems ? `${problems} problem(s)` : 'ok: 7 screens, no overflow, no script errors');
})();
