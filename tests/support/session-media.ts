import { createHash, randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { SessionMedia, SessionMediaPreview } from '@aicos/contracts';
import type { ApiClient } from './api.js';
export { png, wav } from './media-bytes.js';

/**
 * Cowork 14g fixtures: real image and audio bytes (a decodable PNG, a PCM WAV and the head of a
 * MediaRecorder WebM stream), staged and reviewed through the API exactly as the BFF does.
 */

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
