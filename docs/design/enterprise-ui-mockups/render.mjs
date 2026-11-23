/* global document */
// Renders the detailed Ledger mockups to ./ledger/ and checks each view for horizontal scroll
// and axe (WCAG 2.0–2.2 A/AA) violations. Run from the repo root:
//   node docs/design/enterprise-ui-mockups/render.mjs
// These are checks of the mockups, not of the app.
import { writeFileSync, mkdirSync } from 'node:fs';
import { chromium } from '@playwright/test';
import { AxeBuilder } from '@axe-core/playwright';

const dir = new URL('.', import.meta.url);
const SIZE = { d: [1440, 900], t: [768, 1024], m: [375, 812], z: [720, 450] }; // z = 200 % zoom
const common = [
  ['page', 'd', ''],
  ['page', 'd', 'theme=dark'],
  ['page', 't', ''],
  ['page', 'm', ''],
  ['page', 'm', 'theme=dark'],
  ['page', 'z', ''],
];
const VIEWS = {
  task: [
    ...common,
    ['toast', 'd', 'show=toast'],
    ['sheet', 'd', 'show=sheet'],
    ['sheet', 'm', 'show=sheet'],
    ['dialog-error', 'd', 'show=dialog'],
    ['dialog-error', 'm', 'show=dialog&theme=dark'],
  ],
  company: [
    ...common,
    ['dialog', 'd', 'show=dialog'],
    ['dialog', 'm', 'show=dialog'],
    ['toast', 'd', 'show=toast'],
    ['empty', 'd', 'state=empty'],
    ['empty', 'm', 'state=empty'],
    ['readonly', 'd', 'role=auditor'],
    ['readonly', 'm', 'role=auditor'],
  ],
  agents: [
    ...common,
    ['sheet', 'd', 'show=sheet'],
    ['sheet', 'd', 'show=sheet&theme=dark'],
    ['sheet', 'm', 'show=sheet'],
    ['confirm', 'd', 'show=dialog'],
    ['confirm', 'm', 'show=dialog&theme=dark'],
    ['toast', 'd', 'show=toast'],
    ['readonly', 'd', 'role=auditor'],
  ],
};

mkdirSync(new URL('ledger/', dir), { recursive: true });
const browser = await chromium.launch();
const names = [];
let bad = 0;
for (const [pg, views] of Object.entries(VIEWS)) {
  for (const [view, size, qs] of views) {
    const [width, height] = SIZE[size];
    const ctx = await browser.newContext({ viewport: { width, height } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(new URL(`${pg}.html?dir=ledger&${qs}`, dir).href, { waitUntil: 'networkidle' });
    await page.evaluate(() => document.fonts.ready);
    const name = `${pg}-${view}-${width}-${qs.includes('dark') ? 'dark' : 'light'}`;
    const hscroll = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    const axe = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze();
    await page.screenshot({ path: new URL(`ledger/${name}.png`, dir).pathname });
    names.push(name);
    if (hscroll || axe.violations.length || errors.length) {
      bad++;
      const v = axe.violations.map((x) => `${x.id}: ${x.nodes.map((n) => n.target).join(', ')}`);
      console.log(name, { hscroll, errors, violations: v });
    }
    await ctx.close();
  }
}
writeFileSync(
  new URL('ledger/index.html', dir),
  `<!doctype html><meta charset=utf-8><title>Ledger — detailed mockups</title><style>body{font:14px system-ui;margin:24px;background:#eee}div{display:flex;gap:16px;flex-wrap:wrap;align-items:flex-start}figure{margin:0}img{height:440px;border:1px solid #bbb;background:#fff}</style><h1>Ledger — detailed mockups (${names.length} views)</h1><div>${names.map((n) => `<figure><img src="${n}.png" alt=""><figcaption>${n}</figcaption></figure>`).join('')}</div>`,
);
const ctx = await browser.newContext({ viewport: { width: 2400, height: 1200 } });
const sheet = await ctx.newPage();
await sheet.goto(new URL('ledger/index.html', dir).href);
await sheet.screenshot({ path: new URL('ledger/contact-sheet.png', dir).pathname, fullPage: true });
await browser.close();
console.log(`views ${names.length}, with issues ${bad}`);
