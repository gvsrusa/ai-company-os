import { crc32, inflateSync } from 'node:zlib';

/**
 * Minimal PNG decoder and pixel comparison for implemented-UI review (DES-006, ADR-0040).
 *
 * Supports exactly what headless Chromium produces for screenshots: 8-bit truecolour (RGB, colour
 * type 2) or truecolour with alpha (RGBA, colour type 6), non-interlaced. Anything else is refused
 * with a clear error instead of being guessed at. Chunk CRCs are verified.
 */
export interface DecodedPng {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel, row-major. */
  rgba: Uint8Array;
}

export class PngError extends Error {
  constructor(message: string) {
    super(`unsupported or corrupt PNG: ${message}`);
    this.name = 'PngError';
  }
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Chromium caps screenshots well below this; it bounds the memory a hostile PNG can claim. */
const MAX_PIXELS = 20_000_000;

export function decodePng(buf: Buffer): DecodedPng {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE))
    throw new PngError('missing PNG signature');
  let pos = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  let sawHeader = false;
  let sawEnd = false;
  const idat: Buffer[] = [];
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    if (pos + 12 + len > buf.length) throw new PngError(`truncated ${type} chunk`);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    const crc = buf.readUInt32BE(pos + 8 + len);
    if (crc32(buf.subarray(pos + 4, pos + 8 + len)) !== crc)
      throw new PngError(`bad CRC in ${type} chunk`);
    pos += 12 + len;
    if (!sawHeader && type !== 'IHDR') throw new PngError('IHDR must be the first chunk');
    if (type === 'IHDR') {
      if (sawHeader) throw new PngError('more than one IHDR chunk');
      if (len !== 13) throw new PngError('bad IHDR length');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const [depth, colour, compression, filter, interlace] = [
        data[8],
        data[9],
        data[10],
        data[11],
        data[12],
      ];
      if (depth !== 8) throw new PngError(`bit depth ${depth} (only 8 is supported)`);
      if (colour !== 2 && colour !== 6)
        throw new PngError(`colour type ${colour} (only RGB and RGBA are supported)`);
      if (compression !== 0 || filter !== 0) throw new PngError('unknown compression or filter');
      if (interlace !== 0) throw new PngError('interlaced images are not supported');
      if (width < 1 || height < 1 || width * height > MAX_PIXELS)
        throw new PngError(`dimensions ${width}x${height} out of range`);
      channels = colour === 6 ? 4 : 3;
      sawHeader = true;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      sawEnd = true;
      break;
    }
  }
  if (!sawHeader || !sawEnd || idat.length === 0) throw new PngError('missing IHDR, IDAT or IEND');
  const stride = width * channels;
  const expected = (stride + 1) * height;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch {
    throw new PngError('image data does not inflate to the declared size');
  }
  if (raw.length !== expected) throw new PngError('image data size does not match the header');

  const out = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const off = y * (stride + 1);
    const ft = raw[off] ?? 0;
    for (let i = 0; i < stride; i++) {
      const x = raw[off + 1 + i] ?? 0;
      const a = i >= channels ? (cur[i - channels] ?? 0) : 0;
      const b = prev[i] ?? 0;
      const c = i >= channels ? (prev[i - channels] ?? 0) : 0;
      let v: number;
      switch (ft) {
        case 0:
          v = x;
          break;
        case 1:
          v = x + a;
          break;
        case 2:
          v = x + b;
          break;
        case 3:
          v = x + ((a + b) >> 1);
          break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default:
          throw new PngError(`unknown row filter ${ft}`);
      }
      cur[i] = v & 0xff;
    }
    const base = y * width * 4;
    for (let px = 0; px < width; px++) {
      const s = px * channels;
      const d = base + px * 4;
      out[d] = cur[s] ?? 0;
      out[d + 1] = cur[s + 1] ?? 0;
      out[d + 2] = cur[s + 2] ?? 0;
      out[d + 3] = channels === 4 ? (cur[s + 3] ?? 0) : 255;
    }
    [prev, cur] = [cur, prev];
  }
  return { width, height, rgba: out };
}

/** Per-channel difference (out of 255) at or below which pixels count as equal (antialiasing). */
export const CHANNEL_TOLERANCE = 8;

export interface PixelDiff {
  /** Differing pixels in the overlap plus every pixel outside it. */
  differingPixels: number;
  /** max(area A, area B): the denominator of the deviation. */
  totalPixels: number;
  /** differingPixels / totalPixels, in [0, 1]. */
  deviation: number;
}

/**
 * Compares two same-viewport screenshots. Where sizes differ, the overlapping top-left area is
 * compared and the rest of the larger image counts as differing.
 */
export function diffPngs(a: Buffer, b: Buffer, tolerance = CHANNEL_TOLERANCE): PixelDiff {
  const x = decodePng(a);
  const y = decodePng(b);
  const w = Math.min(x.width, y.width);
  const h = Math.min(x.height, y.height);
  const totalPixels = Math.max(x.width * x.height, y.width * y.height);
  let differing = totalPixels - w * h;
  for (let row = 0; row < h; row++) {
    let i = row * x.width * 4;
    let j = row * y.width * 4;
    for (let col = 0; col < w; col++, i += 4, j += 4) {
      if (
        Math.abs((x.rgba[i] ?? 0) - (y.rgba[j] ?? 0)) > tolerance ||
        Math.abs((x.rgba[i + 1] ?? 0) - (y.rgba[j + 1] ?? 0)) > tolerance ||
        Math.abs((x.rgba[i + 2] ?? 0) - (y.rgba[j + 2] ?? 0)) > tolerance ||
        Math.abs((x.rgba[i + 3] ?? 0) - (y.rgba[j + 3] ?? 0)) > tolerance
      )
        differing++;
    }
  }
  return { differingPixels: differing, totalPixels, deviation: differing / totalPixels };
}
