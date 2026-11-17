import { crc32, deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decodePng, diffPngs } from './png-diff.js';

/** Test-only PNG encoder: one filter type per row, cycling 0..4, so every filter is decoded. */
function encode(
  w: number,
  h: number,
  px: (x: number, y: number) => [number, number, number, number],
  opts: { alpha?: boolean; colour?: number; depth?: number; interlace?: number } = {},
): Buffer {
  const ch = opts.alpha === false ? 3 : 4;
  const stride = w * ch;
  const rows: Buffer[] = [];
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const cur = Buffer.alloc(stride);
    for (let x = 0; x < w; x++) {
      const p = px(x, y);
      for (let k = 0; k < ch; k++) cur[x * ch + k] = p[k]!;
    }
    const ft = y % 5;
    const f = Buffer.alloc(stride + 1);
    f[0] = ft;
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? cur[i - ch]! : 0;
      const b = prev[i]!;
      const c = i >= ch ? prev[i - ch]! : 0;
      const pred =
        ft === 0
          ? 0
          : ft === 1
            ? a
            : ft === 2
              ? b
              : ft === 3
                ? (a + b) >> 1
                : (() => {
                    const p = a + b - c;
                    const pa = Math.abs(p - a);
                    const pb = Math.abs(p - b);
                    const pc = Math.abs(p - c);
                    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
                  })();
      f[i + 1] = (cur[i]! - pred) & 0xff;
    }
    rows.push(f);
    prev = cur;
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = opts.depth ?? 8;
  ihdr[9] = opts.colour ?? (ch === 4 ? 6 : 2);
  ihdr[12] = opts.interlace ?? 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const gradient = (x: number, y: number): [number, number, number, number] => [
  (x * 37 + y) & 0xff,
  (y * 53) & 0xff,
  (x * y) & 0xff,
  255,
];

describe('PNG decoder (DES-006)', () => {
  it('decodes RGBA and RGB with every row filter', () => {
    for (const alpha of [true, false]) {
      const d = decodePng(encode(13, 11, gradient, { alpha }));
      expect([d.width, d.height]).toEqual([13, 11]);
      for (let y = 0; y < 11; y++)
        for (let x = 0; x < 13; x++)
          expect([...d.rgba.subarray((y * 13 + x) * 4, (y * 13 + x) * 4 + 4)]).toEqual(
            gradient(x, y),
          );
    }
  });

  it('refuses formats Chromium does not produce, and corrupt data', () => {
    expect(() => decodePng(encode(2, 2, gradient, { interlace: 1 }))).toThrow(/interlaced/);
    expect(() => decodePng(encode(2, 2, gradient, { depth: 16 }))).toThrow(/bit depth 16/);
    expect(() => decodePng(encode(2, 2, gradient, { colour: 3 }))).toThrow(/colour type 3/);
    expect(() => decodePng(Buffer.from('not a png at all'))).toThrow(/signature/);
    const bad = encode(2, 2, gradient);
    bad[bad.length - 20] = bad[bad.length - 20]! ^ 0xff;
    expect(() => decodePng(bad)).toThrow(/CRC|inflate|size/);
    // IHDR must come first, once.
    const ok = encode(2, 2, gradient);
    const ihdr = ok.subarray(8, 8 + 25);
    const rest = ok.subarray(8 + 25);
    const sig = ok.subarray(0, 8);
    expect(() => decodePng(Buffer.concat([sig, ihdr, ihdr, rest]))).toThrow(/more than one IHDR/);
    const idatLen = rest.readUInt32BE(0) + 12;
    const idat = rest.subarray(0, idatLen);
    expect(() => decodePng(Buffer.concat([sig, idat, ihdr, rest.subarray(idatLen)]))).toThrow(
      /IHDR must be the first chunk/,
    );
  });
});

describe('pixel diff (DES-006)', () => {
  it('identical images deviate 0', () => {
    const a = encode(20, 10, gradient);
    expect(diffPngs(a, a)).toEqual({ differingPixels: 0, totalPixels: 200, deviation: 0 });
  });

  it('ignores per-channel differences up to the tolerance (antialiasing noise)', () => {
    const a = encode(10, 10, () => [100, 100, 100, 255]);
    const b = encode(10, 10, () => [108, 92, 100, 255]);
    const c = encode(10, 10, (x) => (x < 5 ? [109, 100, 100, 255] : [100, 100, 100, 255]));
    expect(diffPngs(a, b).deviation).toBe(0);
    expect(diffPngs(a, c).deviation).toBe(0.5);
  });

  it('counts the non-overlapping area as differing, over the larger area', () => {
    const a = encode(10, 10, () => [0, 0, 0, 255]);
    const b = encode(10, 20, () => [0, 0, 0, 255]);
    expect(diffPngs(a, b)).toEqual({ differingPixels: 100, totalPixels: 200, deviation: 0.5 });
    const wide = encode(20, 5, () => [0, 0, 0, 255]);
    // overlap 10x5 equal; larger area 100 → 50 differing
    expect(diffPngs(a, wide).deviation).toBe(0.5);
  });
});
