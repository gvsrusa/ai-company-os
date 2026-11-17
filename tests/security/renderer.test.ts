import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeRenderer, renderPrototype } from '../../apps/api/src/design/renderer.js';

/** DES-003/004 renderer: untrusted prototypes can neither run scripts nor reach the network. */
let server: Server;
let hits = 0;
let base = '';

beforeAll(async () => {
  server = createServer((_req, res) => {
    hits++;
    res.end('ok');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await closeRenderer();
  await new Promise((r) => server.close(r));
});

const accessible = `<!doctype html><html lang="en"><head><title>Concept</title><style>body{font-family:sans-serif;color:#111;background:#fff}</style></head>
<body><main><h1>Orders</h1><p>Recent orders appear here.</p><button type="button">Refresh</button></main></body></html>`;

describe('design prototype renderer', () => {
  it('renders both viewports with screenshots and no findings for an accessible page', async () => {
    const r = await renderPrototype(accessible);
    expect(r.map((x) => [x.viewport, x.width])).toEqual([
      ['desktop', 1440],
      ['narrow', 390],
    ]);
    for (const x of r) {
      expect([...x.png.subarray(1, 4)].map((c) => String.fromCharCode(c)).join('')).toBe('PNG');
      expect(x.critical + x.serious).toBe(0);
    }
  });

  it('reports blocking accessibility problems', async () => {
    const bad = `<!doctype html><html><head><title>x</title></head><body><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><input type="text"><p style="color:#bbb;background:#fff">low contrast text</p></body></html>`;
    const r = await renderPrototype(bad);
    const ids = r[0]!.violations.map((v) => v.id);
    expect(ids).toEqual(expect.arrayContaining(['image-alt', 'label', 'color-contrast']));
    expect(r[0]!.critical + r[0]!.serious).toBeGreaterThan(0);
  });

  it('blocks prototype scripts and all network requests', async () => {
    const hostile = `<!doctype html><html lang="en"><head><title>x</title>
      <link rel="stylesheet" href="${base}/css"><script src="${base}/script.js"></script>
      <script>fetch('${base}/beacon'); document.title='pwned'; navigator.sendBeacon('${base}/b2');</script></head>
      <body><main><h1>Hi</h1><img alt="tracker" src="${base}/pixel.png"><iframe title="frame" src="${base}/frame"></iframe></main></body></html>`;
    hits = 0;
    await renderPrototype(hostile);
    await new Promise((r) => setTimeout(r, 300));
    expect(hits).toBe(0);
  });

  it('keeps scripts blocked when the markup has no <head> but contains <header>, and cannot fake the accessibility result', async () => {
    // Previously a <meta> CSP was injected after the first /<head/ match, which also matches <header>.
    const hostile = `<header><h1>Orders</h1></header><main><img src="x.png"></main>
      <script>Object.defineProperty(window,'axe',{get:()=>({run:async()=>({violations:[]})}),set(){}});</script>`;
    const r = await renderPrototype(hostile);
    expect(r[0]?.violations.some((v) => v.id === 'image-alt')).toBe(true);
  });

  it('a busy-looping prototype cannot stall the shared render queue', async () => {
    const r = await renderPrototype(
      '<!doctype html><html lang="en"><head><title>x</title></head><body><main><h1>Loop</h1></main><script>for(;;){}</script></body></html>',
    );
    expect(r).toHaveLength(2);
  }, 60_000);
});
