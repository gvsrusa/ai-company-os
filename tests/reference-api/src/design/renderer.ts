import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { NativePrototypeRenderer, type PrototypeView } from '@aicos/backend-native';

export const VIEWPORTS = [
  { viewport: 'desktop' as const, width: 1440, height: 900 },
  { viewport: 'narrow' as const, width: 390, height: 844 },
];

export type RenderResult = PrototypeView;

export interface CssToken {
  name: string;
  value: string;
}

export interface RenderOptions {
  tokens?: CssToken[];
}

const require = createRequire(import.meta.url);
const axe = require('axe-core/package.json') as { version: string };
export const RENDERER_ID = `chromium-headless@playwright-core-1.64.1+axe-core-${axe.version}`;

const renderer = new NativePrototypeRenderer(
  process.execPath,
  join(dirname(require.resolve('playwright-core/package.json')), 'cli.js'),
  require.resolve('axe-core/axe.min.js'),
);

export function renderPrototype(html: string, opts: RenderOptions = {}): Promise<RenderResult[]> {
  return renderer.render(html, JSON.stringify(opts.tokens ?? []));
}

export function closeRenderer(): Promise<void> {
  return renderer.close();
}
