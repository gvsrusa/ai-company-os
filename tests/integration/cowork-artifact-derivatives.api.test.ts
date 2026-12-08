import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TaskDetail } from '@aicos/contracts';
import {
  accept,
  artifact,
  CRITERIA,
  evidence,
  png,
  previewWorld,
  reviewed,
  sha,
  write,
  type PreviewWorld,
} from '../support/criterion-preview.js';
import {
  derivativePath,
  readImage,
  readPage,
  render,
  status,
  type Selection,
} from '../support/artifact-derivatives.js';

/**
 * Cowork 22b (ADR-0233): render and validate a derivative of the exact reviewed source. Real
 * PostgreSQL under app_runtime, the native API and real Keycloak principals. Sources are stored
 * as a worker stores them; every derivative is requested and read through a criterion selection.
 */
let w: PreviewWorld;
let t: Awaited<ReturnType<typeof reviewed>>;
beforeAll(async () => {
  w = await previewWorld('artifact-derivatives');
  t = await reviewed(w, 'Quarterly report');
}, 120_000);
afterAll(async () => {
  await w?.api.close();
  await w?.db.drop();
});

const live = (evidenceId: string, position = 2): Selection => ({
  position,
  criterion: CRITERIA[position]!,
  taskVersion: t.version,
  evidenceId,
});
/** An independent reader: the manifest digest recomputed from the page list. */
const manifestDigest = (pages: { page: number; kind: string; sha256: string }[]) =>
  sha(Buffer.from(pages.map((p) => `${p.page}:${p.kind}:${p.sha256}\n`).join('')));
const textOf = (bytes: string) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/** Run-file write evidence on the reviewed run. */
async function fileEvidence(seq: number, path: string, text: string) {
  const v = await write(w, t.run.id, seq, path, text);
  return { ...v, ev: await evidence(w, 'run', t.run.id, `artifact:${v.id}`, v.digest) };
}
/** Stored-artifact evidence on the task. */
async function artifactEvidence(bytes: Buffer, type: string, kind = 'file_content') {
  const id = await artifact(w, bytes, { type, kind, run: t.run.id });
  return { id, ev: await evidence(w, 'run', t.run.id, `artifact:${id}`, sha(bytes)) };
}

describe('derivatives of representative formats', () => {
  it('renders Markdown, code and diff writes as inert text pages traced to the source', async () => {
    const md = await fileEvidence(
      20,
      'docs/report.md',
      '# Totals\n\n| a | b |\n<script>x</script>\n',
    );
    const before = await status(w, w.dave, t.task.id, live(md.ev));
    expect(before).toMatchObject({ state: 'not_requested', derivativeId: null, pages: [] });
    expect(before.source).toMatchObject({
      kind: 'run_file',
      runId: t.run.id,
      seq: 20,
      path: 'docs/report.md',
      sha256: md.digest,
      mime: 'text/plain; charset=utf-8',
    });
    expect(before.context).toMatchObject({
      taskId: t.task.id,
      taskVersion: t.version,
      citation: 'proposed',
      position: 2,
      criterion: CRITERIA[2],
      evidenceId: md.ev,
    });

    const d = await render(w, w.dave, t.task.id, live(md.ev));
    expect(d).toMatchObject({
      state: 'available',
      reason: null,
      format: 'markdown',
      jobState: 'completed',
      renderer: { build: 'aicos-inert@2026.12.1', profile: 'inert-v1' },
      fidelityLoss: ['shown_as_source'],
      pinned: false,
      truncated: false,
    });
    expect(d.expiresAt).not.toBeNull();
    expect(d.pages).toHaveLength(1);
    expect(d.outputSha256).toBe(manifestDigest(d.pages));
    const p = await readPage(
      w,
      w.dave,
      t.task.id,
      { ...live(md.ev), sha256: d.pages[0]!.sha256 },
      0,
    );
    expect(p.text).toBe('# Totals\n\n| a | b |\n<script>x</script>\n');
    expect(textOf(p.text!)).toBe(d.pages[0]!.sha256);
    // Rendering again returns the same derivative: deduplicated by source revision and build.
    expect((await render(w, w.dave, t.task.id, live(md.ev))).derivativeId).toBe(d.derivativeId);

    const code = await fileEvidence(21, 'src/main.rs', 'fn main() {}\n');
    expect((await render(w, w.dave, t.task.id, live(code.ev))).format).toBe('code');
    const diff = await fileEvidence(22, 'fix.patch', '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-1\n+2\n');
    expect((await render(w, w.dave, t.task.id, live(diff.ev))).format).toBe('diff');
  });

  it('renders CSV as a bounded table and HTML flattened without active content', async () => {
    const csv = await artifactEvidence(
      Buffer.from('region,total\r\n"North, East","1,200"\nSouth,"say ""hi"""\n'),
      'text/csv; charset=utf-8',
    );
    const sheet = await render(w, w.dave, t.task.id, live(csv.ev));
    expect(sheet).toMatchObject({ state: 'available', format: 'csv' });
    expect(sheet.pages[0]).toMatchObject({ kind: 'table', mime: 'application/json' });
    const table = await readPage(
      w,
      w.dave,
      t.task.id,
      { ...live(csv.ev), sha256: sheet.pages[0]!.sha256 },
      0,
    );
    expect(table.table).toEqual({
      columns: 2,
      rows: [
        ['region', 'total'],
        ['North, East', '1,200'],
        ['South', 'say "hi"'],
      ],
    });

    const html = await artifactEvidence(
      Buffer.from(
        '<html><head><script>fetch("https://x.test")</script><link rel="stylesheet" href="https://x.test/a.css"></head>' +
          '<body><h1>Totals</h1><p>All 12 rows &amp; columns.</p><img src="https://x.test/p.png"><iframe src="https://x.test"></iframe></body></html>',
      ),
      'text/html; charset=utf-8',
      'prototype',
    );
    const flat = await render(w, w.dave, t.task.id, live(html.ev));
    expect(flat).toMatchObject({
      state: 'available',
      format: 'html',
      fidelityLoss: ['markup_removed', 'scripts_removed', 'external_references_dropped'],
    });
    const text = (
      await readPage(w, w.dave, t.task.id, { ...live(html.ev), sha256: flat.pages[0]!.sha256 }, 0)
    ).text!;
    expect(text).toContain('Totals');
    expect(text).toContain('All 12 rows & columns.');
    expect(text).not.toMatch(/fetch|x\.test|<|iframe/);
  });

  it('passes a validated PNG through byte for byte', async () => {
    const image = png(5, 4);
    const pic = await artifactEvidence(image, 'image/png', 'screenshot');
    const d = await render(w, w.dave, t.task.id, live(pic.ev));
    expect(d).toMatchObject({ state: 'available', format: 'png' });
    expect(d.pages[0]).toMatchObject({ kind: 'image', width: 5, height: 4, sha256: sha(image) });
    const page = await readPage(
      w,
      w.dave,
      t.task.id,
      { ...live(pic.ev), sha256: d.pages[0]!.sha256 },
      0,
    );
    expect(page.image).toEqual({ width: 5, height: 4 });
    const bytes = await readImage(
      w,
      w.dave,
      t.task.id,
      { ...live(pic.ev), sha256: d.pages[0]!.sha256 },
      0,
    );
    expect(Buffer.compare(bytes, image)).toBe(0);
    // A text page has no image bytes.
    expect(
      (
        await w.dave.get(
          derivativePath(t.task.id, { ...live(pic.ev), sha256: sha(image) }, 1, true),
          w.h,
        )
      ).status,
    ).toBe(404);
  });

  it('refuses converter formats, damaged input, disguised types, limits and remote links', async () => {
    const cases: [() => Promise<{ ev: string }>, string, string | null, string][] = [
      [
        () => fileEvidence(30, 'deck.pptx', 'PK\u0003\u0004word/document.xml'),
        'unsupported',
        'pptx',
        'not_qualified',
      ],
      [
        () => fileEvidence(31, 'paper.pdf', '%PDF-1.7\n1 0 obj'),
        'unsupported',
        'pdf',
        'not_qualified',
      ],
      [
        () => fileEvidence(32, 'sheet.xlsx', 'PK\u0003\u0004xl/workbook.xml'),
        'unsupported',
        'xlsx',
        'not_qualified',
      ],
      [() => fileEvidence(33, 'photo.jpeg', 'plain words'), 'corrupted', 'jpeg', 'type_mismatch'],
      [() => fileEvidence(34, 'shot.png', 'not a picture'), 'corrupted', 'png', 'type_mismatch'],
      [
        () => fileEvidence(35, 'notes.txt', '%PDF-1.4 hidden'),
        'corrupted',
        'text',
        'type_mismatch',
      ],
      [
        () => artifactEvidence(Buffer.from([0x61, 0xff, 0xfe, 0x62]), 'text/plain; charset=utf-8'),
        'corrupted',
        'text',
        'invalid_encoding',
      ],
      [
        () => artifactEvidence(Buffer.from('a,"open\n'), 'text/csv; charset=utf-8'),
        'corrupted',
        'csv',
        'invalid_table',
      ],
      [
        () => artifactEvidence(png(2, 2).subarray(0, 40), 'image/png', 'screenshot'),
        'corrupted',
        'png',
        'invalid_image',
      ],
      [
        () => artifactEvidence(png(2, 2, [6000, 6000]), 'image/png', 'screenshot'),
        'unsupported',
        'png',
        'exceeds_limits',
      ],
    ];
    for (const [made, state, format, reason] of cases) {
      const { ev } = await made();
      const d = await render(w, w.dave, t.task.id, live(ev));
      expect({ state: d.state, format: d.format, reason: d.reason }).toEqual({
        state,
        format,
        reason,
      });
      expect(d.pages).toEqual([]);
      expect(d.outputSha256).toBeNull();
    }
    const remote = await evidence(
      w,
      'task',
      t.task.id,
      'https://example.test/report.pdf',
      sha(Buffer.from('x')),
    );
    const r = await render(w, w.dave, t.task.id, live(remote));
    expect(r).toMatchObject({ state: 'unsupported', reason: 'external_source', source: null });
    const wrong = await artifactEvidence(Buffer.from('bytes'), 'text/plain; charset=utf-8');
    const mismatched = await evidence(
      w,
      'task',
      t.task.id,
      `artifact:${wrong.id}`,
      sha(Buffer.from('other')),
    );
    expect((await render(w, w.dave, t.task.id, live(mismatched))).state).toBe('mismatched');
  });
});

describe('the reviewed source stays pinned', () => {
  it('keeps the recorded derivative readable after a newer write and shares it across criteria', async () => {
    const task = await reviewed(w, 'Pinned report');
    const v1 = await write(w, task.run.id, 10, 'report.md', 'Total: 10\n');
    const ev = await evidence(w, 'run', task.run.id, `artifact:${v1.id}`, v1.digest);
    const sel = (position: number): Selection => ({
      position,
      criterion: CRITERIA[position]!,
      taskVersion: task.version,
      evidenceId: ev,
    });
    const proposed = await render(w, w.dave, task.task.id, sel(0));
    // The same source cited for another criterion reuses the derivative within its custody scope.
    const sibling = await render(w, w.dave, task.task.id, sel(2));
    expect(sibling.derivativeId).toBe(proposed.derivativeId);
    expect(sibling.context.position).toBe(2);

    await accept(w, task.task.id, task.version, {
      reviewedRunId: task.run.id,
      evidenceIds: [ev],
      criterionAssessments: [
        { position: 0, criterion: CRITERIA[0], assessment: 'supported', evidenceIds: [ev] },
        { position: 1, criterion: CRITERIA[1], assessment: 'unassessed' },
        { position: 2, criterion: CRITERIA[2], assessment: 'unassessed' },
      ],
    }).expect(200);
    const receipt = TaskDetail.parse(
      (await w.alice.get(`/v1/tasks/${task.task.id}`, w.h).expect(200)).body,
    ).acceptance!;
    await write(w, task.run.id, 11, 'report.md', 'Total: 99\n');
    const recorded: Selection = {
      position: 0,
      criterion: CRITERIA[0]!,
      transitionId: receipt.transitionId,
      evidenceId: ev,
    };
    const historical = await render(w, w.dave, task.task.id, recorded);
    expect(historical).toMatchObject({
      state: 'available',
      derivativeId: proposed.derivativeId,
      pinned: true,
      expiresAt: null,
      context: { citation: 'recorded', transitionId: receipt.transitionId },
      source: { kind: 'run_file', seq: 10, sha256: v1.digest },
    });
    const page = await readPage(
      w,
      w.carol,
      task.task.id,
      { ...recorded, sha256: historical.pages[0]!.sha256 },
      0,
    );
    expect(page.text).toBe('Total: 10\n');
    // A criterion the receipt recorded no evidence for stays "None recorded".
    const none = await status(w, w.carol, task.task.id, {
      position: 1,
      criterion: CRITERIA[1]!,
      transitionId: receipt.transitionId,
    });
    expect(none).toMatchObject({ state: 'none_recorded', source: null, derivativeId: null });
    // Rendering never records acceptance or evidence.
    expect(
      (
        await w.db.su.query(
          `SELECT 1 FROM task_transitions WHERE task_id=$1 AND to_state='accepted'`,
          [task.task.id],
        )
      ).rowCount,
    ).toBe(1);
  });
});

describe('lifecycle', () => {
  it('expires an unused unpinned derivative, records the disposal and renders afresh', async () => {
    const f = await fileEvidence(40, 'expire.md', 'old\n');
    const d = await render(w, w.dave, t.task.id, live(f.ev));
    await w.db.su.query(
      `UPDATE artifact_derivatives SET last_used_at = now() - interval '31 days' WHERE id = $1`,
      [d.derivativeId],
    );
    const gone = await status(w, w.dave, t.task.id, live(f.ev));
    expect(gone).toMatchObject({ state: 'expired', derivativeId: null, pages: [] });
    const receipt = await w.db.su.query(
      `SELECT reason, pages_disposed, bytes_disposed FROM artifact_derivative_disposals WHERE derivative_id = $1`,
      [d.derivativeId],
    );
    expect(receipt.rows).toEqual([{ reason: 'expired', pages_disposed: 1, bytes_disposed: '4' }]);
    expect(
      (
        await w.db.su.query(`SELECT 1 FROM artifact_derivative_pages WHERE derivative_id=$1`, [
          d.derivativeId,
        ])
      ).rowCount,
    ).toBe(0);
    await w.dave
      .get(derivativePath(t.task.id, { ...live(f.ev), sha256: d.pages[0]!.sha256 }, 0), w.h)
      .expect(404);
    const again = await render(w, w.dave, t.task.id, live(f.ev));
    expect(again.state).toBe('available');
    expect(again.derivativeId).not.toBe(d.derivativeId);
    expect(again.pages[0]!.sha256).toBe(d.pages[0]!.sha256);
  });

  it('reports a job whose worker was lost and supersedes it on the next request', async () => {
    const f = await fileEvidence(41, 'lost.md', 'lost\n');
    const d = await render(w, w.dave, t.task.id, live(f.ev));
    await w.db.su.query(
      `UPDATE artifact_derivatives SET job_state='leased', outcome=NULL, completed_at=NULL,
              lease_owner='isolated-worker-1', lease_expires_at=now() - interval '1 minute'
        WHERE id = $1`,
      [d.derivativeId],
    );
    const lost = await status(w, w.dave, t.task.id, live(f.ev));
    expect(lost).toMatchObject({ state: 'unavailable', reason: 'worker_lost', jobState: 'leased' });
    await w.dave
      .get(derivativePath(t.task.id, { ...live(f.ev), sha256: d.pages[0]!.sha256 }, 0), w.h)
      .expect(404);
    const next = await render(w, w.dave, t.task.id, live(f.ev));
    expect(next).toMatchObject({ state: 'available', jobState: 'completed' });
    expect(next.derivativeId).not.toBe(d.derivativeId);
    const receipt = await w.db.su.query(
      `SELECT reason FROM artifact_derivative_disposals WHERE derivative_id = $1`,
      [d.derivativeId],
    );
    expect(receipt.rows).toEqual([{ reason: 'superseded' }]);
  });

  it('stops serving and rendering with a retired renderer build', async () => {
    const f = await fileEvidence(42, 'retired.md', 'retired\n');
    const d = await render(w, w.dave, t.task.id, live(f.ev));
    await w.db.su.query(
      `INSERT INTO artifact_renderer_retirements (renderer_build, reason) VALUES ('aicos-inert@2026.12.1', 'flaw found')`,
    );
    try {
      const s = await status(w, w.dave, t.task.id, live(f.ev));
      expect(s).toMatchObject({ state: 'unavailable', reason: 'renderer_retired', pages: [] });
      await w.dave
        .get(derivativePath(t.task.id, { ...live(f.ev), sha256: d.pages[0]!.sha256 }, 0), w.h)
        .expect(404);
      expect((await render(w, w.dave, t.task.id, live(f.ev))).state).toBe('unavailable');
      const receipt = await w.db.su.query(
        `SELECT reason FROM artifact_derivative_disposals WHERE derivative_id = $1`,
        [d.derivativeId],
      );
      expect(receipt.rows).toEqual([{ reason: 'renderer_retired' }]);
    } finally {
      await w.db.su.query(`DELETE FROM artifact_renderer_retirements`);
    }
  });

  it('renders once under concurrent requests', async () => {
    const f = await fileEvidence(43, 'race.md', 'race\n');
    const all = await Promise.all([0, 1, 2, 3].map(() => render(w, w.dave, t.task.id, live(f.ev))));
    expect(new Set(all.map((d) => d.derivativeId)).size).toBe(1);
    expect(
      (
        await w.db.su.query(
          `SELECT 1 FROM artifact_derivatives WHERE artifact_id=$1 AND disposed_at IS NULL`,
          [f.id],
        )
      ).rowCount,
    ).toBe(1);
  });
});
