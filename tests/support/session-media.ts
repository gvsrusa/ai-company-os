import { createHash, randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { expect } from 'vitest';
import { SessionMedia, SessionMediaPreview } from '@aicos/contracts';
import type { ApiClient } from './api.js';

/**
 * Cowork 14g fixtures: real image and audio bytes (a decodable PNG, a PCM WAV and the head of a
 * MediaRecorder WebM stream), staged and reviewed through the API exactly as the BFF does.
 */
const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(b: Buffer) {
  let c = 0xffffffff;
  for (const x of b) c = CRC[(c ^ x) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** A decodable RGB PNG of `w`×`h` with one colour. */
export function png(w = 4, h = 3, rgb: [number, number, number] = [30, 90, 200]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.concat(
    Array.from({ length: h }, () =>
      Buffer.from([0, ...Array.from({ length: w }, () => rgb).flat()]),
    ),
  );
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 16-bit mono PCM WAV at 8 kHz of `seconds` of silence. */
export function wav(seconds = 2) {
  const rate = 8000;
  const data = rate * 2 * seconds;
  const b = Buffer.alloc(44 + data);
  b.write('RIFF', 0, 'ascii');
  b.writeUInt32LE(36 + data, 4);
  b.write('WAVEfmt ', 8, 'ascii');
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36, 'ascii');
  b.writeUInt32LE(data, 40);
  return b;
}

export const sha = (b: Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
export const mediaBase = (sid: string) => `/v1/cowork-sessions/${sid}/media`;

export function intake(bytes: Buffer, over: Record<string, unknown> = {}) {
  return {
    clientUploadId: randomUUID(),
    modality: 'image',
    source: 'file',
    privacyClass: 'standard',
    fileName: 'chart.png',
    declaredType: 'image/png',
    dataBase64: bytes.toString('base64'),
    ...over,
  };
}

export async function stage(
  who: ApiClient,
  h: Record<string, string>,
  sid: string,
  body: Record<string, unknown>,
) {
  const r = await who.post(mediaBase(sid), body, h);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return SessionMedia.parse(r.body);
}

export async function preview(who: ApiClient, h: Record<string, string>, sid: string, mid: string) {
  const r = await who.post(`${mediaBase(sid)}/${mid}/preview`, {}, h);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return SessionMediaPreview.parse(r.body);
}

/** The raw bytes of a media item, as the BFF fetches them. */
export function content(who: ApiClient, h: Record<string, string>, sid: string, mid: string) {
  return who
    .get(`${mediaBase(sid)}/${mid}/content`, h)
    .buffer(true)
    .parse((r, cb) => {
      const parts: Buffer[] = [];
      r.on('data', (c: Buffer) => parts.push(c));
      r.on('end', () => cb(null, Buffer.concat(parts)));
    });
}
