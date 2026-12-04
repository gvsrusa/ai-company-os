import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { OIDC } from '../support/env.js';

/**
 * Visual tour (ADR-0211): every screen reachable from an organization, at 375 / 768 / 1440 px in
 * light and dark, with axe (WCAG 2.2 AA) and a sideways-scroll check. Opt-in, slow:
 * `VISUAL_TOUR=1 pnpm test:e2e visual-tour`. `TOUR_TENANT` picks the organization (default: the
 * one with the most links on its home page). Screens land in test-results/screens/tour/.
 */
test.skip(!process.env.VISUAL_TOUR, 'set VISUAL_TOUR=1 to run the visual tour');
test.setTimeout(60 * 60_000);

const shots = 'test-results/screens/tour';
const WIDTHS = [375, 768, 1440];
const SCHEMES = ['dark', 'light'] as const;
// One example of each route: ids collapse to ":id" so 50 runs are visited once.
const shape = (path: string) =>
  path.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}|[0-9A-HJKMNP-TV-Z]{26}/gi, ':id').replace(/\?.*/, '');
const slug = (path: string) =>
  path
    .replace(/^\/t\/[^/]+/, '')
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-|-$/g, '') || 'home';

test('visual tour of every screen', async ({ page }) => {
  mkdirSync(shots, { recursive: true });
  await page.goto('/');
  await page.locator('#username').fill('alice@alpha.test');
  await page.locator('#password').fill(OIDC.password);
  await page.locator('#kc-login').click();
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

  const orgs = await page
    .locator('main a[href^="/t/"]')
    .evaluateAll((as) => as.map((a) => a.getAttribute('href') ?? ''));
  let home = process.env.TOUR_TENANT ? `/t/${process.env.TOUR_TENANT}` : '';
  if (!home) {
    let best = -1;
    for (const o of [...new Set(orgs)].slice(0, 15)) {
      await page.goto(o);
      const n = await page.locator('main a[href^="/t/"]').count();
      if (n > best) [best, home] = [n, o];
    }
  }
  expect(home, 'an organization to tour').not.toBe('');
  const tenant = home.split('/')[2] ?? '';

  // Breadth-first over same-tenant links, one page per route shape.
  const seen = new Set<string>();
  const queue = [home];
  const visit: string[] = [];
  while (queue.length && visit.length < 60) {
    const path = queue.shift() ?? '';
    const key = shape(path);
    if (seen.has(key)) continue;
    seen.add(key);
    const res = await page.goto(path);
    if (!res || res.status() >= 400) continue;
    visit.push(path);
    const links = await page
      .locator(`a[href^="/t/${tenant}"]`)
      .evaluateAll((as) => as.map((a) => (a.getAttribute('href') ?? '').split('#')[0] ?? ''));
    for (const l of links) if (l && !seen.has(shape(l))) queue.push(l);
  }

  const report: {
    path: string;
    scheme: string;
    width: number;
    axe: string[];
    overflow: boolean;
  }[] = [];
  for (const scheme of SCHEMES) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const path of visit) {
      await page.goto(path);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate(() => document.fonts.ready);
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth > window.innerWidth,
        );
        const audit = await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
          .analyze();
        const axe = audit.violations.map((v) => `${v.id} (${v.nodes.length})`);
        await page.screenshot({
          path: `${shots}/${slug(path)}-${scheme}-${width}.png`,
          fullPage: true,
        });
        report.push({ path: shape(path), scheme, width, axe, overflow });
        expect.soft(axe, `${path} ${scheme} ${width}`).toEqual([]);
        expect.soft(overflow, `${path} ${scheme} ${width} sideways scroll`).toBe(false);
      }
    }
  }
  writeFileSync(`${shots}/report.json`, JSON.stringify(report, null, 2));
});
