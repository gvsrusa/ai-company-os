import { decodeScreenshot, compareScreenshots } from '@aicos/backend-native';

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

function imageResult<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    throw new PngError(error instanceof Error ? error.message : String(error));
  }
}

export function decodePng(buf: Buffer): DecodedPng {
  return imageResult(() => decodeScreenshot(buf));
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
  return imageResult(() => compareScreenshots(a, b, tolerance));
}
