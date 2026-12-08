import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConversionProduction, ConversionProductionPreview } from '@aicos/contracts';
import type { ApiClient } from './api.js';
import { CRITERIA, type PreviewWorld } from './criterion-preview.js';
import { base } from './artifact-production.js';

/**
 * Cowork 23e (ADR-0238 addendum) fixtures: a multipage Markdown report (Unicode, headings, a
 * table, links, an image and code) and hand-built PDFs — text-bearing (compressed content, TJ
 * kerning, an outline and a link), image-only, encrypted and script-bearing — plus requests.
 */
export const FIXTURES = join(process.cwd(), 'tests/fixtures/artifact-production/conversion');
export const fixture = (name: string) => readFileSync(join(FIXTURES, name));

export const MARKDOWN_TO_PDF = {
  profile: 'markdown_to_pdf',
  sourceMime: 'text/markdown; charset=utf-8',
  encoding: 'utf-8',
  title: 'Quarterly field report',
  bounds: { maxPages: 20, maxElements: 500 },
  preserve: { textOrder: true, headings: true, links: true, tables: true, images: false },
  tolerance: { maxTextLossPermille: 0 },
};

export const PDF_TO_MARKDOWN = {
  profile: 'pdf_to_markdown',
  sourceMime: 'application/pdf',
  encoding: null,
  title: null,
  bounds: { maxPages: 20, maxElements: 500 },
  preserve: { textOrder: true, headings: true, links: true, tables: false, images: false },
  tolerance: { maxTextLossPermille: 0 },
};

export function conversionRequest(
  w: PreviewWorld,
  version: number,
  evidenceId: string,
  conversion: Record<string, unknown>,
  over: Record<string, unknown> = {},
) {
  return {
    criterion: { position: 0, criterion: CRITERIA[0]!, taskVersion: version },
    inputs: [{ evidenceId }],
    agentId: w.agent.id,
    skillKey: null,
    location: 'platform_network_denied',
    limits: null,
    conversion,
    ...over,
  };
}

export async function conversionPreview(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  body: Record<string, unknown>,
) {
  const res = await who.post(`${base(task)}/preview`, body, w.h).expect(200);
  return ConversionProductionPreview.parse(res.body);
}

export function conversionConfirm(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  body: Record<string, unknown>,
  previewSha256: string,
  key: string = randomUUID(),
) {
  return who.post(base(task), { ...body, previewSha256 }, { ...w.h, 'Idempotency-Key': key });
}

export async function convert(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  body: Record<string, unknown>,
) {
  const p = await conversionPreview(w, who, task, body);
  const res = await conversionConfirm(w, who, task, body, p.previewSha256).expect(201);
  return { preview: p, job: ConversionProduction.parse(res.body) };
}

export function output(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  job: string,
  role: 'pdf' | 'markdown',
) {
  return who
    .get(`${base(task)}/${job}/outputs/${role}`, w.h)
    .buffer(true)
    .parse((r, cb) => {
      const parts: Buffer[] = [];
      r.on('data', (c: Buffer) => parts.push(c));
      r.on('end', () => cb(null, Buffer.concat(parts)));
    });
}

/** Poppler's pdfinfo/pdftotext, when installed: an independent PDF renderer and text extractor. */
export function poppler(): { version: string } | null {
  try {
    const v = execFileSync('pdftotext', ['-v'], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    return { version: /version ([\d.]+)/.exec(v)?.[1] ?? 'unknown' };
  } catch (e) {
    const err = e as { stderr?: Buffer };
    const m = /version ([\d.]+)/.exec(err.stderr?.toString() ?? '');
    return m ? { version: m[1]! } : null;
  }
}

/** ATX headings as an independent reader shows them after reopening a Markdown file. */
export function atxHeadings(text: string) {
  const out: string[] = [];
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s{0,3}(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    const m = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (m) out.push(m[1]!.replace(/\\([!-/:-@[-`{-~])/g, '$1'));
  }
  return out;
}
