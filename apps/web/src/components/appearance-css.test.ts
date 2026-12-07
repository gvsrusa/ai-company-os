import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Device appearance (Cowork slice 24) forces dark mode with a copy of the system-dark token
 * blocks. This keeps the copy identical, so a person's choice can never introduce a colour the
 * Panes token set (ADR-0213) does not already have.
 */
const css = readFileSync(fileURLToPath(new URL('../app/globals.css', import.meta.url)), 'utf8');

const SYSTEM_DARK =
  ":root:not([data-appearance-mode='light']),\n  .appearance-scope[data-mode='system'] {";
const FORCED_DARK = ":root[data-appearance-mode='dark'],\n.appearance-scope[data-mode='dark'] {";

/** The declarations of each rule whose selector is exactly `selector`, in file order. */
function declarations(selector: string): Map<string, string>[] {
  const out: Map<string, string>[] = [];
  let from = 0;
  for (;;) {
    const at = css.indexOf(selector, from);
    if (at < 0) return out;
    const open = css.indexOf('{', at);
    const close = css.indexOf('}', open);
    const rule = new Map<string, string>();
    for (const m of css.slice(open + 1, close).matchAll(/(--[\w-]+|color-scheme):\s*([^;]+);/g)) {
      rule.set(m[1]!, m[2]!.trim());
    }
    out.push(rule);
    from = close;
  }
}

/** Bodies of `@media <query> {` blocks that mention `needle`. */
const media = (query: string, needle: string) =>
  css
    .split(`@media ${query} {`)
    .slice(1)
    .map((b) => b.slice(0, b.indexOf('\n}')))
    .filter((b) => b.includes(needle));

const values = (b: string) =>
  [...b.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => `${m[1]}:${m[2]}`);

describe('forced appearance tokens', () => {
  it('dark mode on <html> and the preview reuses exactly the system-dark values', () => {
    // System dark: the legacy-alias block, the shadcn block, then the contrast block.
    const [legacy, shadcn, contrast] = declarations(SYSTEM_DARK);
    expect(contrast).toBeDefined();
    const system = new Map([...legacy!, ...shadcn!]);
    expect(system.size).toBeGreaterThan(40);
    const [forced] = declarations(FORCED_DARK);
    expect(Object.fromEntries(forced!)).toEqual(Object.fromEntries(system));
  });

  it('every block that applies system-dark tokens steps aside when the person chooses light', () => {
    const blocks = media('(prefers-color-scheme: dark)', '--');
    expect(blocks.length).toBeGreaterThanOrEqual(2);
    for (const block of blocks)
      expect(block).toContain(":root:not([data-appearance-mode='light'])");
  });

  it('forced dark under Increase Contrast matches the system dark contrast values', () => {
    const [systemBlock] = media('(prefers-contrast: more) and (prefers-color-scheme: dark)', '--');
    const forced = media('(prefers-contrast: more)', "[data-appearance-mode='dark']");
    expect(forced).toHaveLength(1);
    expect(values(forced[0]!)).toEqual(values(systemBlock!));
  });

  it('compact density only applies with a fine pointer on wide screens', () => {
    const i = css.indexOf(":root[data-appearance-density='compact'] .list-row");
    const before = css.lastIndexOf('@media', i);
    expect(css.slice(before, i)).toContain('(min-width: 1024px) and (pointer: fine)');
  });
});
