/* global document */
// Screenshots the running app (http://localhost:3000) as a real signed-in user and reports
// horizontal scroll and axe (WCAG 2.0–2.2 A/AA) violations per view.
//   node docs/design/enterprise-ui-implemented/shoot.mjs <user> <outPrefix> <name=path[@Button]>...
// Sizes: 1440 light+dark, 768 light, 375 light+dark, 720×450 (200 % zoom). Set SIZES=d to shoot 1440 light only.
import { chromium } from '@playwright/test';
import { AxeBuilder } from '@axe-core/playwright';

const [user, prefix, ...targets] = process.argv.slice(2);
const out = new URL('.', import.meta.url).pathname;
const ALL = [
  ['1440-light', 1440, 900, 'light'],
  ['1440-dark', 1440, 900, 'dark'],
  ['768-light', 768, 1024, 'light'],
  ['375-light', 375, 812, 'light'],
  ['375-dark', 375, 812, 'dark'],
  ['720x450-zoom200', 720, 450, 'light'], // same layout as 1440×900 at 200 % zoom
];
const sizes = process.env.SIZES === 'd' ? ALL.slice(0, 1) : ALL;

const browser = await chromium.launch();
let bad = 0;
for (const [label, width, height, colorScheme] of sizes) {
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme });
  const page = await ctx.newPage();
  await page.goto('http://localhost:3000/');
  await page.fill('#username', user);
  await page.fill('#password', 'dev-only-Password1!'); // DEV-ONLY realm user
  await page.click('#kc-login');
  await page.waitForURL(/localhost:3000\//);
  for (const t of targets) {
    // name=path, optionally followed by @Button name to click before the screenshot.
    const name = t.slice(0, t.indexOf('='));
    const rest = t.slice(t.indexOf('=') + 1);
    const [path, click] = rest.split('@');
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto('http://localhost:3000' + path, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(400);
    if (click) {
      await page.getByRole('button', { name: click, exact: true }).first().click();
      await page.waitForTimeout(500);
    }
    const hscroll = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    const axe = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze();
    await page.screenshot({ path: `${out}${prefix}${name}-${label}.png` });
    const v = axe.violations.map(
      (x) => `${x.id}: ${x.nodes.map((n) => n.target.join(' ')).join(', ')}`,
    );
    if (hscroll || v.length || errors.length) bad++;
    console.log(`${name}-${label}`, hscroll ? 'HSCROLL' : '', errors.join('|'), v.join(' || '));
    page.removeAllListeners('pageerror');
  }
  await ctx.close();
}
await browser.close();
console.log(`views ${sizes.length * targets.length}, with issues ${bad}`);
