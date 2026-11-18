import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { chromium, type Browser } from 'playwright-core';
import { SAFE_CSS_NAME, SAFE_CSS_VALUE } from '@aicos/contracts';

/**
 * Renders a design concept prototype in headless Chromium at the review viewports (DES-003) and
 * runs axe accessibility checks (DES-004).
 *
 * Prototypes are untrusted HTML. The page is served with a Content-Security-Policy header that forbids every
 * script and every network fetch (`default-src 'none'`, inline styles and data: images only),
 * the browser context is offline, and every request is aborted. axe is evaluated through the
 * DevTools protocol, which CSP does not govern, so the prototype's own scripts never run.
 *
 * Design system tokens (DES-005) are applied as CSS custom properties on the root element through
 * the CSSOM (`style.setProperty`), never as stylesheet text, after each name and value has
 * passed the strict token grammar; a value therefore cannot leave its declaration. The computed
 * value of every property is read back and the render fails if any was rejected.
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
  /** Computed value of each injected design token on the root element. */
  cssVars: Record<string, string>;
}

export interface CssToken {
  name: string;
  value: string;
}

export interface RenderOptions {
  tokens?: CssToken[];
}

let browser: Promise<Browser> | undefined;
// ponytail: one render at a time per API instance; move rendering to a worker pool if review volume grows.
let queue: Promise<unknown> = Promise.resolve();

export const RENDERER_ID = `chromium-headless@playwright-core-1.64.1+axe-core-${(JSON.parse(readFileSync(createRequire(import.meta.url).resolve('axe-core/package.json'), 'utf8')) as { version: string }).version}`;

const ORIGIN = 'https://prototype.invalid/';
const APPLY_TOKENS = `(list) => {
  const root = document.documentElement;
  for (const t of list) root.style.setProperty(t.name, t.value);
  const cs = getComputedStyle(root);
  return Object.fromEntries(list.map((t) => [t.name, cs.getPropertyValue(t.name).trim()]));
}`;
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

async function renderOnce(html: string, tokens: CssToken[]): Promise<RenderResult[]> {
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
      let cssVars: Record<string, string> = {};
      if (tokens.length) {
        // The token list is grammar-checked JSON; it is embedded as a literal argument.
        cssVars = (await bounded(
          page.evaluate(`(${APPLY_TOKENS})(${JSON.stringify(tokens)})`),
        )) as Record<string, string>;
        const missing = tokens.filter((t) => !cssVars[t.name]);
        if (missing.length)
          throw new Error(
            `design tokens were not applied: ${missing.map((t) => t.name).join(', ')}`,
          );
      }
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
        cssVars,
      });
    } finally {
      await context.close();
    }
  }
  return results;
}

export function renderPrototype(html: string, opts: RenderOptions = {}): Promise<RenderResult[]> {
  const tokens = opts.tokens ?? [];
  // Defence in depth: callers pass grammar-checked tokens; refuse anything else outright.
  for (const t of tokens)
    if (!SAFE_CSS_NAME.test(t.name) || !SAFE_CSS_VALUE.test(t.value))
      return Promise.reject(new Error(`unsafe design token ${JSON.stringify(t.name)}`));
  const job = queue.then(() => renderOnce(html, tokens));
  queue = job.catch(() => undefined);
  return job;
}

export async function closeRenderer(): Promise<void> {
  if (browser) await (await browser).close();
  browser = undefined;
}
