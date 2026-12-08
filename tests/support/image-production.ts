import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { ImageProduction, ImageProductionPreview } from '@aicos/contracts';
import type { ApiClient } from './api.js';
import { artifact, CRITERIA, evidence, sha, type PreviewWorld } from './criterion-preview.js';
import { base } from './artifact-production.js';

/**
 * Cowork 23b fixtures: known images (an RGB gradient with a solid block, an RGBA image, a JPEG
 * photo, a JPEG whose EXIF asks for rotation), a masked-edit pair and a labeled recognition
 * sample, stored as a worker stores run artifacts and offered as run evidence. The independent
 * reader below is this file's own PNG decoder (node:zlib, unfiltering by hand) and a JPEG marker
 * walk: it shares no code with the API's producer or validator.
 */
const DIR = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/artifact-production/image');
export const fixture = (name: string) => readFileSync(join(DIR, name));
export const LABELS = JSON.parse(
  readFileSync(join(DIR, 'recognition-labels.json'), 'utf8'),
) as Record<string, string>;

/** Run evidence holding image `bytes` (a PNG as a screenshot, anything else as a run file). */
export async function imageEvidence(w: PreviewWorld, run: string, bytes: Buffer) {
  const png = bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const id = await artifact(
    w,
    bytes,
    png ? { run, kind: 'screenshot', type: 'image/png' } : { run },
  );
  return {
    artifactId: id,
    evidenceId: await evidence(w, 'run', run, `artifact:${id}`, sha(bytes)),
  };
}

type Spec = Record<string, unknown>;

export const PROCESS: Spec = {
  operation: 'process',
  instruction: null,
  masks: [],
  process: { crop: null, resize: null },
  output: { format: 'png', quality: null },
  generate: null,
  model: null,
  consent: [],
  spend: null,
  expected: null,
};

export function imageRequest(
  w: PreviewWorld,
  version: number,
  evidenceIds: string[],
  image: Spec = {},
  over: Record<string, unknown> = {},
) {
  return {
    criterion: { position: 0, criterion: CRITERIA[0]!, taskVersion: version },
    inputs: evidenceIds.map((evidenceId) => ({ evidenceId })),
    agentId: w.agent.id,
    skillKey: null,
    location: 'platform_network_denied',
    limits: null,
    image: { ...PROCESS, ...image },
    ...over,
  };
}

/** A model operation's request with every reviewed field filled (consent for every input). */
export function modelSpec(operation: 'generate' | 'edit' | 'recognize', inputs: number): Spec {
  return {
    operation,
    instruction: operation === 'recognize' ? 'Read the text' : 'Make the background white',
    masks: operation === 'edit' && inputs > 1 ? [{ input: 0, mask: 1 }] : [],
    process: null,
    output: operation === 'recognize' ? null : { format: 'png', quality: null },
    generate: operation === 'generate' ? { width: 64, height: 64, count: 1 } : null,
    model: { routeId: randomUUID() },
    consent: Array.from({ length: inputs }, (_, input) => ({
      input,
      consentSha256: `sha256:${'b'.repeat(64)}`,
    })),
    spend: { perImageMaxMicros: 40_000, batchMaxMicros: 160_000 },
    expected: null,
  };
}

export async function imagePreview(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  body: Record<string, unknown>,
) {
  const res = await who.post(`${base(task)}/preview`, body, w.h).expect(200);
  return ImageProductionPreview.parse(res.body);
}

export function imageConfirm(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  body: Record<string, unknown>,
  previewSha256: string,
  key: string = randomUUID(),
) {
  return who.post(base(task), { ...body, previewSha256 }, { ...w.h, 'Idempotency-Key': key });
}

export async function produceImages(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  body: Record<string, unknown>,
) {
  const p = await imagePreview(w, who, task, body);
  const res = await imageConfirm(w, who, task, body, p.previewSha256).expect(201);
  return { preview: p, job: ImageProduction.parse(res.body) };
}

export function imageDownload(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  job: string,
  output: string,
) {
  return who
    .get(`${base(task)}/${job}/outputs/image/${output}`, w.h)
    .buffer(true)
    .parse((r, cb) => {
      const parts: Buffer[] = [];
      r.on('data', (c: Buffer) => parts.push(c));
      r.on('end', () => cb(null, Buffer.concat(parts)));
    });
}

/** An independent PNG reader: 8-bit RGB/RGBA, non-interlaced; returns RGBA pixels and chunk types. */
export function readPng(b: Buffer) {
  if (!b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw new Error('not PNG');
  let i = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let color = 0;
  const idat: Buffer[] = [];
  const chunks: string[] = [];
  while (i < b.length) {
    const len = b.readUInt32BE(i);
    const type = b.toString('latin1', i + 4, i + 8);
    const data = b.subarray(i + 8, i + 8 + len);
    chunks.push(type);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8]!;
      color = data[9]!;
      if (data[12] !== 0) throw new Error('interlaced');
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    i += 12 + len;
  }
  const channels = color === 6 ? 4 : color === 2 ? 3 : 0;
  if (depth !== 8 || !channels) throw new Error(`unsupported PNG ${depth}/${color}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(width * height * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)]!;
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? line[x - channels]! : 0;
      const up = prev[x]!;
      const c = x >= channels ? prev[x - channels]! : 0;
      const p = a + up - c;
      const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - up), Math.abs(p - c)];
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      const add = [0, a, up, (a + up) >> 1, paeth][f];
      if (add === undefined) throw new Error(`filter ${f}`);
      line[x] = (line[x]! + add) & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const s = x * channels;
      out.set(
        [line[s]!, line[s + 1]!, line[s + 2]!, channels === 4 ? line[s + 3]! : 255],
        (y * width + x) * 4,
      );
    }
    prev = line;
  }
  return { width, height, alpha: channels === 4, px: out, chunks };
}

/** An independent JPEG header walk: size from the first SOF and the APPn segments present. */
export function readJpeg(b: Buffer) {
  if (b[0] !== 0xff || b[1] !== 0xd8) throw new Error('not JPEG');
  let i = 2;
  const segments: string[] = [];
  while (i + 4 <= b.length && b[i] === 0xff) {
    const m = b[i + 1]!;
    const len = b.readUInt16BE(i + 2);
    if (m >= 0xc0 && m <= 0xc3)
      return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7), segments };
    if (m >= 0xe0 && m <= 0xef) segments.push(`APP${m - 0xe0}`);
    i += 2 + len;
  }
  throw new Error('no SOF');
}
