import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  AnyArtifactProductionList,
  ConversionProduction,
  TaskEvidence,
} from '@aicos/contracts';
import { previewWorld, reviewed, sha, type PreviewWorld } from '../support/criterion-preview.js';
import { base, inputEvidence, lostJob } from '../support/artifact-production.js';
import {
  atxHeadings,
  conversionConfirm,
  conversionPreview,
  conversionRequest,
  convert,
  fixture,
  MARKDOWN_TO_PDF,
  output,
  PDF_TO_MARKDOWN,
  poppler,
} from '../support/conversion-production.js';

/**
 * Cowork 23e (ADR-0238 addendum): Markdown → PDF and text-bearing PDF → Markdown, each its own
 * profile with its own delivered digest, measured fidelity, stated losses and independent-reader
 * receipt; Markdown → DOCX is honestly unavailable. Real PostgreSQL under app_runtime, the native
 * API and real Keycloak principals; sources are stored as a worker stores run artifacts.
 */
type Job = z.infer<typeof ConversionProduction>;
let w: PreviewWorld;
let t: Awaited<ReturnType<typeof reviewed>>;
let mdInput: Awaited<ReturnType<typeof inputEvidence>>;
let pdfInput: Awaited<ReturnType<typeof inputEvidence>>;
let toPdf: ReturnType<typeof conversionRequest>;
let toMd: ReturnType<typeof conversionRequest>;
let pdfJob: Job;
let mdJob: Job;
const REPORT = fixture('report.md');
const reader = poppler();

beforeAll(async () => {
  w = await previewWorld('document-conversion');
  t = await reviewed(w, 'Quarterly field report');
  mdInput = await inputEvidence(w, t.run.id, REPORT);
  pdfInput = await inputEvidence(w, t.run.id, fixture('text-bearing.pdf'));
  toPdf = conversionRequest(w, t.version, mdInput.evidenceId, MARKDOWN_TO_PDF);
  toMd = conversionRequest(w, t.version, pdfInput.evidenceId, PDF_TO_MARKDOWN);
}, 120_000);
afterAll(async () => {
  await w?.api.close();
  await w?.db.drop();
});

const checks = (j: Job) => Object.fromEntries(j.validation!.checks.map((c) => [c.id, c.outcome]));

describe('Markdown → PDF', () => {
  it('previews the source, target, expected losses and checks before anything runs', async () => {
    const p = await conversionPreview(w, w.alice, t.task.id, toPdf);
    expect(p).toMatchObject({
      format: 'conversion',
      location: 'platform_network_denied',
      target: { role: 'pdf', mime: 'application/pdf' },
      acceptance: { operation: 'compare_pages' },
      conflicts: [],
    });
    expect(p.inputs[0]!.source.sha256).toBe(sha(REPORT));
    expect(p.inputs[0]!.detected).toMatchObject({ headings: 6, tables: 1, images: 1, links: 2 });
    expect(p.target.pages).toBeGreaterThan(1);
    expect(p.expectedLosses.map((l) => l.kind)).toEqual(['image_not_embedded']);
    expect(p.checks).toHaveLength(9);
    expect((await conversionPreview(w, w.alice, t.task.id, toPdf)).previewSha256).toBe(
      p.previewSha256,
    );
    const list = AnyArtifactProductionList.parse(
      (await w.alice.get(base(t.task.id), w.h).expect(200)).body,
    );
    expect(list.items).toHaveLength(0);
  });

  it('produces a multipage PDF whose measured fidelity passes every requested check', async () => {
    const { preview, job } = await convert(w, w.alice, t.task.id, toPdf);
    pdfJob = job;
    expect(job.state).toBe('validated');
    expect(job.attempts[0]).toMatchObject({ inputsRehashed: true, outcome: 'completed' });
    expect(job.outputs).toHaveLength(1);
    const out = job.outputs[0]!;
    expect(out).toMatchObject({ role: 'pdf', mime: 'application/pdf', key: 'markdown_to_pdf' });
    expect(out.losses.map((l) => `${l.kind}:${l.element}`)).toEqual(['image_not_embedded:image 1']);
    expect(Object.values(checks(job)).every((c) => c === 'passed')).toBe(true);
    expect(job.validation!.expected).toMatchObject({
      textLossPermille: 0,
      outputPages: preview.target.pages,
      tables: 1,
      images: 1,
    });
    expect(job.independentlyAccepted).toBe(false);
  });

  it('delivers digest-checked PDF bytes as an attachment, never through the raw artifact URL', async () => {
    const out = pdfJob.outputs[0]!;
    const res = await output(w, w.dave, t.task.id, pdfJob.id, 'pdf').expect(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="converted-.*\.pdf"/);
    expect(res.headers['cache-control']).toBe('no-store');
    const bytes = res.body as Buffer;
    expect(sha(bytes)).toBe(out.sha256);
    expect(bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const ids = await w.db.su.query<{ artifact_id: string }>(
      `SELECT artifact_id FROM artifact_production_outputs WHERE job_id = $1`,
      [pdfJob.id],
    );
    for (const r of ids.rows) await w.dave.get(`/v1/artifacts/${r.artifact_id}`, w.h).expect(404);
    // The source is untouched and still addressable on its own.
    const src = await w.db.su.query<{ sha256: string }>(
      `SELECT sha256 FROM artifacts WHERE id = $1`,
      [mdInput.artifactId],
    );
    expect(src.rows[0]!.sha256).toBe(sha(REPORT));
  });

  it('offers the validated PDF as task evidence without accepting the task', async () => {
    const ev = TaskEvidence.parse(
      (await w.dave.get(`/v1/tasks/${t.task.id}/evidence`, w.h).expect(200)).body,
    );
    expect(ev.evidence.find((e) => e.id === pdfJob.evidenceId)).toMatchObject({
      evidenceType: 'artifact_production',
    });
    const task = await w.db.su.query<{ state: string }>(`SELECT state FROM tasks WHERE id = $1`, [
      t.task.id,
    ]);
    expect(task.rows[0]!.state).toBe('in_review');
  });

  it('compares a reader receipt with the delivered page count and the source text', async () => {
    const out = pdfJob.outputs[0]!;
    const pages = pdfJob.validation!.expected!.outputPages as number;
    const wrong = ConversionProduction.parse(
      (
        await w.dave
          .post(
            `${base(t.task.id)}/${pdfJob.id}/reader-receipts`,
            {
              outputSha256: out.sha256,
              reader: { name: 'test reader', version: '1' },
              operation: 'compare_pages',
              observation: { pages: pages + 1, text: 'Quarterly field report' },
            },
            w.h,
          )
          .expect(201)
      ).body,
    );
    expect(wrong.readerReceipts[0]).toMatchObject({ outcome: 'failed' });
    expect(wrong.readerReceipts[0]!.mismatches.join(' ')).toContain('pages');
    expect(wrong.readerReceipts[0]!.losses[0]!.kind).toBe('text_loss');
    expect(wrong.independentlyAccepted).toBe(false);
    // An edit/reopen receipt is not how a PDF is accepted.
    await w.dave
      .post(
        `${base(t.task.id)}/${pdfJob.id}/reader-receipts`,
        {
          outputSha256: out.sha256,
          reader: { name: 'x', version: '1' },
          operation: 'edit_reopen',
          observation: { find: 'a', replace: 'b', reopenedText: '', headings: [] },
        },
        w.h,
      )
      .expect(400);
    // Another file's digest is refused.
    const other = await w.dave
      .post(
        `${base(t.task.id)}/${pdfJob.id}/reader-receipts`,
        {
          outputSha256: `sha256:${'0'.repeat(64)}`,
          reader: { name: 'x', version: '1' },
          operation: 'compare_pages',
          observation: { pages, text: '' },
        },
        w.h,
      )
      .expect(409);
    expect(other.body.code).toBe('artifact_production_inactive');
  });

  // Poppler is the independent renderer; it is installed on qualification hosts.
  it.skipIf(!reader)(
    'opens in an independent renderer with the same page count, page size and text order',
    async () => {
      const res = await output(w, w.dave, t.task.id, pdfJob.id, 'pdf').expect(200);
      const dir = mkdtempSync(join(tmpdir(), 'aicos-pdf-'));
      const file = join(dir, 'report.pdf');
      writeFileSync(file, res.body as Buffer);
      const info = execFileSync('pdfinfo', [file]).toString();
      const pages = Number(/Pages:\s+(\d+)/.exec(info)![1]);
      expect(pages).toBe(pdfJob.validation!.expected!.outputPages);
      expect(info).toMatch(/Page size:\s+595 x 842 pts/);
      const text = execFileSync('pdftotext', ['-enc', 'UTF-8', file, '-']).toString();
      expect(text).toContain('Zürich');
      expect(text).toContain('“steady demand”');
      expect(text.indexOf('Region 1: findings')).toBeLessThan(text.indexOf('Totals by region'));
      const r = ConversionProduction.parse(
        (
          await w.dave
            .post(
              `${base(t.task.id)}/${pdfJob.id}/reader-receipts`,
              {
                outputSha256: pdfJob.outputs[0]!.sha256,
                reader: { name: 'poppler pdftotext', version: reader!.version },
                operation: 'compare_pages',
                observation: { pages, text },
              },
              w.h,
            )
            .expect(201)
        ).body,
      );
      expect(r.readerReceipts.at(-1)).toMatchObject({ outcome: 'passed', mismatches: [] });
      expect(r.readerReceipts.at(-1)!.observation).toMatchObject({ textLossPermille: 0 });
      expect(r.independentlyAccepted).toBe(true);
    },
  );
});

describe('text-bearing PDF → Markdown', () => {
  it('previews the PDF’s pages, outline and links, and the losses Markdown makes', async () => {
    const p = await conversionPreview(w, w.alice, t.task.id, toMd);
    expect(p.inputs[0]!.detected).toMatchObject({
      mime: 'application/pdf',
      pages: 2,
      headings: 2,
      links: 1,
      images: 0,
    });
    expect(p.target).toMatchObject({ role: 'markdown', mime: 'text/markdown; charset=utf-8' });
    expect(p.acceptance.operation).toBe('edit_reopen');
    expect(p.expectedLosses.map((l) => l.kind)).toEqual(
      expect.arrayContaining([
        'layout_not_preserved',
        'page_breaks_dropped',
        'table_structure_not_detected',
        'link_position_approximate',
      ]),
    );
  });

  it('produces editable Markdown with headings, text order and link targets intact', async () => {
    ({ job: mdJob } = await convert(w, w.alice, t.task.id, toMd));
    expect(mdJob.state).toBe('validated');
    expect(Object.values(checks(mdJob)).every((c) => c === 'passed')).toBe(true);
    const res = await output(w, w.dave, t.task.id, mdJob.id, 'markdown').expect(200);
    expect(res.headers['content-type']).toBe('text/markdown; charset=utf-8');
    const text = (res.body as Buffer).toString('utf8');
    expect(sha(res.body as Buffer)).toBe(mdJob.outputs[0]!.sha256);
    expect(text).toContain('# Field notes');
    expect(text).toContain('Café owners reported steady demand.');
    expect(text).toContain('<https://example.test/survey>');
    expect(atxHeadings(text)).toEqual(['Field notes', 'Next steps']);
  });

  it('is edited, saved and reopened by an independent reader, bound to the delivered digest', async () => {
    const res = await output(w, w.dave, t.task.id, mdJob.id, 'markdown').expect(200);
    const dir = mkdtempSync(join(tmpdir(), 'aicos-md-'));
    const file = join(dir, 'notes.md');
    writeFileSync(file, res.body as Buffer);
    const edit = { find: 'steady demand', replace: 'record demand' };
    writeFileSync(file, readFileSync(file, 'utf8').replace(edit.find, edit.replace));
    const reopened = readFileSync(file, 'utf8');
    const receipt = (reopenedText: string, headings: string[]) => ({
      outputSha256: mdJob.outputs[0]!.sha256,
      reader: { name: 'node fs + ATX reader', version: process.version },
      operation: 'edit_reopen',
      observation: { ...edit, reopenedText, headings },
    });
    const lost = ConversionProduction.parse(
      (
        await w.dave
          .post(
            `${base(t.task.id)}/${mdJob.id}/reader-receipts`,
            receipt(reopened.replace('record demand', 'steady demand'), atxHeadings(reopened)),
            w.h,
          )
          .expect(201)
      ).body,
    );
    expect(lost.readerReceipts[0]!.outcome).toBe('failed');
    expect(lost.independentlyAccepted).toBe(false);
    const ok = ConversionProduction.parse(
      (
        await w.dave
          .post(
            `${base(t.task.id)}/${mdJob.id}/reader-receipts`,
            receipt(reopened, atxHeadings(reopened)),
            w.h,
          )
          .expect(201)
      ).body,
    );
    expect(ok.readerReceipts.at(-1)).toMatchObject({
      outcome: 'passed',
      operation: 'edit_reopen',
      mismatches: [],
    });
    expect(ok.independentlyAccepted).toBe(true);
    // An edit that does not occur exactly once in the delivered file is not an observation.
    await w.dave
      .post(
        `${base(t.task.id)}/${mdJob.id}/reader-receipts`,
        { ...receipt(reopened, []), observation: { ...receipt(reopened, []).observation, find: 'zzz' } },
        w.h,
      )
      .expect(400);
  });

  it('fails validation when the criterion needs table structure a PDF does not carry', async () => {
    const tables = conversionRequest(w, t.version, pdfInput.evidenceId, {
      ...PDF_TO_MARKDOWN,
      preserve: { ...PDF_TO_MARKDOWN.preserve, tables: true },
    });
    const p = await conversionPreview(w, w.alice, t.task.id, tables);
    expect(p.conflicts.join(' ')).toContain('Tables were requested');
    const { job } = await convert(w, w.alice, t.task.id, tables);
    expect(job.state).toBe('validation_failed');
    expect(checks(job).tables).toBe('failed');
    expect(job.outputs).toHaveLength(1);
    expect(job.evidenceId).toBeNull();
  });
});

describe('losses, refusals and recovery', () => {
  it('states missing glyphs and fails text fidelity beyond the tolerance', async () => {
    const cjk = await inputEvidence(
      w,
      t.run.id,
      Buffer.from('# 漢字 summary\n\nThe 漢字 figures are final.\n'),
    );
    const body = conversionRequest(w, t.version, cjk.evidenceId, MARKDOWN_TO_PDF);
    const p = await conversionPreview(w, w.alice, t.task.id, body);
    expect(p.expectedLosses.map((l) => l.kind)).toContain('missing_glyph');
    expect(p.conflicts.join(' ')).toContain('no glyph');
    const { job } = await convert(w, w.alice, t.task.id, body);
    expect(job.state).toBe('validation_failed');
    expect(checks(job).text_order).toBe('failed');
    expect(job.outputs[0]!.losses.map((l) => l.kind)).toContain('missing_glyph');
    expect(job.evidenceId).toBeNull();
    // The same source with a tolerance the loss fits in validates.
    const tolerant = conversionRequest(w, t.version, cjk.evidenceId, {
      ...MARKDOWN_TO_PDF,
      preserve: { ...MARKDOWN_TO_PDF.preserve, headings: false },
      tolerance: { maxTextLossPermille: 400 },
    });
    expect((await convert(w, w.alice, t.task.id, tolerant)).job.state).toBe('validated');
  });

  it('refuses image-only, encrypted, active, foreign-typed and oversized sources specifically', async () => {
    const cases: [Buffer, Record<string, unknown>, string][] = [
      [fixture('image-only.pdf'), PDF_TO_MARKDOWN, 'image_only_pdf'],
      [fixture('encrypted.pdf'), PDF_TO_MARKDOWN, 'encrypted_input'],
      [fixture('active.pdf'), PDF_TO_MARKDOWN, 'active_content'],
      [Buffer.from('# Hi\n\n<script>alert(1)</script>\n'), MARKDOWN_TO_PDF, 'active_content'],
      [fixture('text-bearing.pdf'), MARKDOWN_TO_PDF, 'unsupported_input'],
      [REPORT, PDF_TO_MARKDOWN, 'unsupported_input'],
    ];
    for (const [bytes, conversion, reason] of cases) {
      const e = await inputEvidence(w, t.run.id, bytes);
      const r = await w.alice
        .post(`${base(t.task.id)}/preview`, conversionRequest(w, t.version, e.evidenceId, conversion), w.h)
        .expect(409);
      expect(r.body.code).toBe('artifact_production_unavailable');
      expect(r.body.errors[0].message).toBe(reason);
    }
    const small = await w.alice
      .post(
        `${base(t.task.id)}/preview`,
        { ...toPdf, limits: { maxInputBytes: 100 } },
        w.h,
      )
      .expect(409);
    expect(small.body.errors[0].message).toBe('exceeds_limits');
    const pages = await w.alice
      .post(
        `${base(t.task.id)}/preview`,
        conversionRequest(w, t.version, mdInput.evidenceId, {
          ...MARKDOWN_TO_PDF,
          bounds: { maxPages: 1, maxElements: 500 },
        }),
        w.h,
      )
      .expect(409);
    expect(pages.body.errors[0].message).toBe('exceeds_limits');
  });

  it('keeps unqualified pairs and private converters unavailable instead of approximating', async () => {
    const docx = await w.alice
      .post(
        `${base(t.task.id)}/preview`,
        conversionRequest(w, t.version, mdInput.evidenceId, {
          ...MARKDOWN_TO_PDF,
          profile: 'markdown_to_docx',
        }),
        w.h,
      )
      .expect(409);
    expect(docx.body.code).toBe('artifact_production_route_unqualified');
    const priv = await w.alice
      .post(`${base(t.task.id)}/preview`, { ...toPdf, location: 'private_worker' }, w.h)
      .expect(409);
    expect(priv.body.code).toBe('artifact_production_route_unqualified');
    await w.alice
      .post(
        `${base(t.task.id)}/preview`,
        conversionRequest(w, t.version, mdInput.evidenceId, {
          ...MARKDOWN_TO_PDF,
          profile: 'docx_to_pdf',
        }),
        w.h,
      )
      .expect(400);
  });

  it('refuses a stale preview and an old task version', async () => {
    const p = await conversionPreview(w, w.alice, t.task.id, toPdf);
    const changed = { ...toPdf, conversion: { ...MARKDOWN_TO_PDF, title: 'Another title' } };
    const res = await conversionConfirm(w, w.alice, t.task.id, changed, p.previewSha256).expect(
      412,
    );
    expect(res.body.code).toBe('artifact_production_preview_stale');
    const old = conversionRequest(w, t.version - 1, mdInput.evidenceId, MARKDOWN_TO_PDF);
    const r2 = await w.alice.post(`${base(t.task.id)}/preview`, old, w.h).expect(412);
    expect(r2.body.code).toBe('artifact_production_preview_stale');
  });

  it('replays a confirm by key and refuses a reused key with another request', async () => {
    const p = await conversionPreview(w, w.alice, t.task.id, toMd);
    const key = 'conversion-replay-0001';
    const [a, b] = await Promise.all([
      conversionConfirm(w, w.alice, t.task.id, toMd, p.previewSha256, key),
      conversionConfirm(w, w.alice, t.task.id, toMd, p.previewSha256, key),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.id).toBe(b.body.id);
    const p2 = await conversionPreview(w, w.alice, t.task.id, toPdf);
    await conversionConfirm(w, w.alice, t.task.id, toPdf, p2.previewSha256, key).expect(422);
  });

  it('recovers a lost worker with one fenced attempt; a duplicate completion adds nothing', async () => {
    const lost = await lostJob(w, pdfJob.id);
    const seen = ConversionProduction.parse(
      (await w.dave.get(`${base(t.task.id)}/${lost}`, w.h).expect(200)).body,
    );
    expect(seen).toMatchObject({ state: 'worker_lost', attempt: 1, outputs: [] });
    const [a, b] = await Promise.all([
      w.alice.post(`${base(t.task.id)}/${lost}/attempts`, {}, w.h),
      w.alice.post(`${base(t.task.id)}/${lost}/attempts`, {}, w.h),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const done = ConversionProduction.parse(
      (await w.dave.get(`${base(t.task.id)}/${lost}`, w.h).expect(200)).body,
    );
    expect(done.state).toBe('validated');
    expect(done.attempts.map((x) => x.outcome)).toEqual(['lost', 'completed']);
    expect(done.outputs).toHaveLength(1);
    // Same source and spec: the same bytes.
    expect(done.outputs[0]!.sha256).toBe(pdfJob.outputs[0]!.sha256);
    await w.alice.post(`${base(t.task.id)}/${lost}/attempts`, {}, w.h).expect(409);
  });

  it('lists conversions beside other production formats', async () => {
    const list = AnyArtifactProductionList.parse(
      (await w.dave.get(base(t.task.id), w.h).expect(200)).body,
    );
    expect(list.items.length).toBeGreaterThan(3);
    expect(list.items.every((j) => j.format === 'conversion')).toBe(true);
  });
});
