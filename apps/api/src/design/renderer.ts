import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { chromium, type Browser } from 'playwright-core';

/**
 * Renders a design concept prototype in headless Chromium at the review viewports (DES-003) and
 * runs axe accessibility checks (DES-004).
 *
 * Prototypes are untrusted HTML. The page is served with a Content-Security-Policy header that forbids every
 * script and every network fetch (`default-src 'none'`, inline styles and data: images only),
 * the browser context is offline, and every request is aborted. axe is evaluated through the
 * DevTools protocol, which CSP does not govern, so the prototype's own scripts never run.
 */
export const VIEWPORTS = [
  { viewport: 'desktop' as const, width: 1440, height: 900 },
  { viewport: 'narrow' as const, width: 390, height: 844 },
];
const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";
const MAX_HEIGHT = 4000;

const axeSource = readFileSync(
  createRequire(import.meta.url).resolve('axe-core/axe.min.js'),
  'utf8',
);

export interface RenderResult {
  viewport: 'desktop' | 'narrow';
  width: number;
  height: number;
  png: Buffer;
  violations: { id: string; impact: string | null; help: string; nodes: number }[];
  critical: number;
  serious: number;
}

let browser: Promise<Browser> | undefined;
// ponytail: one render at a time per API instance; move rendering to a worker pool if review volume grows.
let queue: Promise<unknown> = Promise.resolve();

export const RENDERER_ID = `chromium-headless@playwright-core-1.64.1+axe-core-${(JSON.parse(readFileSync(createRequire(import.meta.url).resolve('axe-core/package.json'), 'utf8')) as { version: string }).version}`;

const ORIGIN = 'https://prototype.invalid/';
const EVAL_TIMEOUT_MS = 15_000;

/** page.evaluate has no timeout of its own; a prototype that busy-loops must not stall the queue. */
function bounded<T>(p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('the prototype did not finish rendering in time')),
        EVAL_TIMEOUT_MS,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

async function renderOnce(html: string): Promise<RenderResult[]> {
  browser ??= chromium.launch({ headless: true, args: ['--disable-gpu', '--no-first-run'] });
  const b = await browser;
  const results: RenderResult[] = [];
  for (const vp of VIEWPORTS) {
    const context = await b.newContext({
      viewport: { width: vp.width, height: vp.height },
      offline: true,
      javaScriptEnabled: true,
      acceptDownloads: false,
      serviceWorkers: 'block',
    });
    try {
      // The CSP travels as a response header, which markup cannot move or disable (unlike <meta>).
      await context.route('**/*', (route) =>
        route.request().url() === ORIGIN && route.request().isNavigationRequest()
          ? route.fulfill({
              status: 200,
              contentType: 'text/html; charset=utf-8',
              headers: { 'Content-Security-Policy': CSP },
              body: html,
            })
          : route.abort(),
      );
      const page = await context.newPage();
      page.setDefaultTimeout(EVAL_TIMEOUT_MS);
      await page.goto(ORIGIN, { waitUntil: 'load' });
      const fullHeight = (await bounded(
        page.evaluate('document.documentElement.scrollHeight'),
      )) as number;
      const png = await page.screenshot(
        fullHeight <= MAX_HEIGHT
          ? { type: 'png', fullPage: true }
          : { type: 'png', clip: { x: 0, y: 0, width: vp.width, height: MAX_HEIGHT } },
      );
      await bounded(page.evaluate(axeSource));
      const axe = (await bounded(
        page.evaluate(
          "axe.run({ runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] } })",
        ),
      )) as { violations: { id: string; impact: string | null; help: string; nodes: unknown[] }[] };
      const violations = axe.violations.map((v) => ({
        id: v.id,
        impact: v.impact,
        help: v.help,
        nodes: v.nodes.length,
      }));
      results.push({
        ...vp,
        png: Buffer.from(png),
        violations,
        critical: violations.filter((v) => v.impact === 'critical').length,
        serious: violations.filter((v) => v.impact === 'serious').length,
      });
    } finally {
      await context.close();
    }
  }
  return results;
}

export function renderPrototype(html: string): Promise<RenderResult[]> {
  const job = queue.then(() => renderOnce(html));
  queue = job.catch(() => undefined);
  return job;
}

export async function closeRenderer(): Promise<void> {
  if (browser) await (await browser).close();
  browser = undefined;
}
