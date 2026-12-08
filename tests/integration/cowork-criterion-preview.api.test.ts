import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TaskDetail } from '@aicos/contracts';
import {
  accept,
  artifact,
  CRITERIA,
  evidence,
  png,
  preview,
  previewPath,
  previewWorld,
  reviewed,
  sha,
  write,
  type PreviewWorld,
} from '../support/criterion-preview.js';

/**
 * Cowork 22a: inspect pinned text, diff and PNG evidence beside the reviewed criterion
 * (reuses ADR-0214). One actual pinned criterion end to end: select, inspect verified bytes,
 * accept, reopen the historical receipt after a newer write of the same path.
 */
let w: PreviewWorld;
beforeAll(async () => {
  w = await previewWorld('criterion-preview');
}, 120_000);
afterAll(async () => {
  await w?.api.close();
  await w?.db.drop();
});

const transitions = async (task: string) =>
  Number(
    (
      await w.db.su.query<{ n: string }>(
        `SELECT count(*) AS n FROM task_transitions WHERE task_id = $1 AND to_state = 'accepted'`,
        [task],
      )
    ).rows[0]!.n,
  );

describe('one pinned criterion end to end', () => {
  it('shows verified text, diff and PNG, records nothing until accepted, and keeps the reviewed bytes after a newer write', async () => {
    const { task, run, version } = await reviewed(w, 'Weekly totals report');
    await write(w, run.id, 10, 'report.md', 'Total: 10\nRows: 3\n');
    const v2 = await write(w, run.id, 11, 'report.md', 'Total: 12\nRows: 3\n');
    const diffEv = await evidence(w, 'run', run.id, `artifact:${v2.id}`, v2.digest);
    const text = Buffer.from('<script>alert(1)</script>\nTotals match the ledger.\n');
    const textArt = await artifact(w, text, { kind: 'test_log' });
    const textEv = await evidence(w, 'task', task.id, `artifact:${textArt}`, sha(text));
    const image = png(4, 3);
    const imageArt = await artifact(w, image, {
      run: run.id,
      type: 'image/png',
      kind: 'screenshot',
    });
    const pngEv = await evidence(w, 'run', run.id, `artifact:${imageArt}`, sha(image));

    // Live selection: a proposed citation, verified against the evidence's digest.
    const diff = await preview(w, w.dave, task.id, {
      position: 1,
      criterion: CRITERIA[1]!,
      taskVersion: version,
      evidenceId: diffEv,
    });
    expect(diff).toMatchObject({
      taskVersion: version,
      position: 1,
      criterion: 'Totals match',
      citation: 'proposed',
      transitionId: null,
      evidence: { evidenceId: diffEv, expectedSha256: v2.digest },
      source: { kind: 'run_file', runId: run.id, seq: 11, path: 'report.md', newerSeq: null },
      preview: { disposition: 'diff', observedSha256: v2.digest },
    });
    const cmp = diff.preview.comparison!;
    expect(cmp.state).toBe('compared');
    expect(cmp.current.seq).toBe(11);
    expect(cmp.previous?.seq).toBe(10);
    const lines = cmp.diff!.hunks.flatMap((h) => h.lines);
    expect(lines).toContainEqual(expect.objectContaining({ op: 'add', text: 'Total: 12' }));
    expect(lines).toContainEqual(expect.objectContaining({ op: 'remove', text: 'Total: 10' }));

    const shown = await preview(w, w.dave, task.id, {
      position: 0,
      criterion: CRITERIA[0]!,
      taskVersion: version,
      evidenceId: textEv,
    });
    expect(shown.preview).toMatchObject({
      disposition: 'text',
      text: text.toString('utf8'),
      truncated: false,
      observedMime: 'text/plain; charset=utf-8',
    });

    const picture = await preview(w, w.dave, task.id, {
      position: 2,
      criterion: CRITERIA[2]!,
      taskVersion: version,
      evidenceId: pngEv,
    });
    expect(picture.preview).toMatchObject({
      disposition: 'png',
      png: { width: 4, height: 3 },
      observedSha256: sha(image),
    });
    const bytes = await w.dave
      .get(
        previewPath(
          task.id,
          {
            position: 2,
            criterion: CRITERIA[2]!,
            taskVersion: version,
            evidenceId: pngEv,
            sha256: sha(image),
          },
          true,
        ),
        w.h,
      )
      .buffer(true)
      .parse((res, cb) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => cb(null, Buffer.concat(parts)));
      })
      .expect(200);
    expect(bytes.headers['content-type']).toBe('image/png');
    expect(bytes.headers['cache-control']).toBe('no-store');
    expect(bytes.headers['x-content-type-options']).toBe('nosniff');
    expect(bytes.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(sha(bytes.body as Buffer)).toBe(sha(image));

    // Opening previews never records acceptance.
    expect(await transitions(task.id)).toBe(0);

    const accepted = await accept(w, task.id, version, {
      reviewedRunId: run.id,
      evidenceIds: [textEv, diffEv, pngEv],
      criterionAssessments: [
        { position: 0, criterion: CRITERIA[0], assessment: 'supported', evidenceIds: [textEv] },
        { position: 1, criterion: CRITERIA[1], assessment: 'supported', evidenceIds: [diffEv] },
        { position: 2, criterion: CRITERIA[2], assessment: 'supported', evidenceIds: [pngEv] },
      ],
    }).expect(200);
    expect(accepted.body.state).toBe('accepted');
    const receipt = TaskDetail.parse(
      (await w.alice.get(`/v1/tasks/${task.id}`, w.h).expect(200)).body,
    ).acceptance!;

    // A later write of the same path leaves the reviewed bytes and diff intact.
    await write(w, run.id, 12, 'report.md', 'Total: 99\n');
    const historical = await preview(w, w.carol, task.id, {
      position: 1,
      criterion: CRITERIA[1]!,
      transitionId: receipt.transitionId,
      evidenceId: diffEv,
    });
    expect(historical).toMatchObject({
      citation: 'recorded',
      transitionId: receipt.transitionId,
      taskVersion: version,
      assessment: 'supported',
      recordedEvidenceIds: [diffEv],
      evidence: { evidenceId: diffEv, expectedSha256: v2.digest },
      source: { kind: 'run_file', seq: 11, path: 'report.md', newerSeq: 12 },
      preview: { disposition: 'diff', observedSha256: v2.digest },
    });
    expect(historical.preview.comparison!.diff).toEqual(cmp.diff);
    expect(historical.preview.comparison!.current.sha256).toBe(v2.digest);

    // Identical criterion text at positions 0 and 1 stays bound by position.
    const first = await preview(w, w.dave, task.id, {
      position: 0,
      criterion: CRITERIA[0]!,
      transitionId: receipt.transitionId,
      evidenceId: textEv,
    });
    expect(first.recordedEvidenceIds).toEqual([textEv]);
    expect(first.preview.disposition).toBe('text');
    // Evidence recorded only for the sibling criterion is not this criterion's.
    await w.dave
      .get(
        previewPath(task.id, {
          position: 0,
          criterion: CRITERIA[0]!,
          transitionId: receipt.transitionId,
          evidenceId: diffEv,
        }),
        w.h,
      )
      .expect(404);
    // Reading the receipt recorded nothing further.
    expect(await transitions(task.id)).toBe(1);
  });

  it('keeps "None recorded" for a receipt that recorded no criterion evidence', async () => {
    const { task, run, version } = await reviewed(w, 'No evidence cited', ['Lists order count']);
    await accept(w, task.id, version, { reviewedRunId: run.id, noEvidenceCited: true }).expect(200);
    const receipt = TaskDetail.parse(
      (await w.alice.get(`/v1/tasks/${task.id}`, w.h).expect(200)).body,
    ).acceptance!;
    const none = await preview(w, w.dave, task.id, {
      position: 0,
      criterion: 'Lists order count',
      transitionId: receipt.transitionId,
    });
    expect(none).toMatchObject({
      citation: 'recorded',
      assessment: null,
      recordedEvidenceIds: [],
      evidence: null,
      source: { kind: 'none' },
      preview: { disposition: 'none_recorded' },
    });
  });
});

describe('preview states', () => {
  let ctx: Awaited<ReturnType<typeof reviewed>>;
  const live = (evidenceId: string, position = 2) => ({
    position,
    criterion: CRITERIA[position]!,
    taskVersion: ctx.version,
    evidenceId,
  });
  beforeAll(async () => {
    ctx = await reviewed(w, 'States');
  });

  it('distinguishes missing digest, changed bytes, missing bytes, external links and active or malformed content', async () => {
    const t = ctx.task.id;
    const body = Buffer.from('plain');
    const art = await artifact(w, body);
    const cases: [string | null, string | null, string][] = [
      [`artifact:${art}`, null, 'digest_mismatch'],
      [`artifact:${art}`, sha(Buffer.from('other')), 'digest_mismatch'],
      [`artifact:${randomUUID()}`, sha(body), 'missing_bytes'],
      [null, sha(body), 'missing_bytes'],
      ['https://example.com/report.png', sha(body), 'unsupported_format'],
    ];
    const html = Buffer.from('<html><body><img src="https://example.com/x.png"></body></html>');
    cases.push([
      `artifact:${await artifact(w, html, { type: 'text/html; charset=utf-8', kind: 'prototype' })}`,
      sha(html),
      'unsupported_format',
    ]);
    const broken = png(2, 2);
    broken[broken.length - 20] ^= 0xff;
    cases.push([
      `artifact:${await artifact(w, broken, { type: 'image/png', kind: 'screenshot' })}`,
      sha(broken),
      'unsupported_format',
    ]);
    const oversized = png(1, 1, [9000, 1]);
    cases.push([
      `artifact:${await artifact(w, oversized, { type: 'image/png', kind: 'screenshot' })}`,
      sha(oversized),
      'unsupported_format',
    ]);
    const binary = Buffer.from([0xff, 0xfe, 0x00, 0x41]);
    cases.push([`artifact:${await artifact(w, binary)}`, sha(binary), 'unsupported_format']);
    for (const [uri, digest, disposition] of cases) {
      const id = await evidence(w, 'task', t, uri, digest);
      const got = await preview(w, w.dave, t, live(id));
      expect({ uri, disposition: got.preview.disposition }).toEqual({ uri, disposition });
      expect(got.preview.text).toBeNull();
      expect(got.preview.png).toBeNull();
    }
    const external = await evidence(w, 'task', t, 'https://example.com/a', null);
    expect((await preview(w, w.dave, t, live(external))).source.kind).toBe('external');
  });

  it('reports a stale task version without reading bytes', async () => {
    const body = Buffer.from('fine');
    const id = await evidence(
      w,
      'task',
      ctx.task.id,
      `artifact:${await artifact(w, body)}`,
      sha(body),
    );
    const stale = await preview(w, w.dave, ctx.task.id, {
      ...live(id),
      taskVersion: ctx.version + 1,
    });
    expect(stale.preview).toMatchObject({ disposition: 'stale_selection', observedSha256: null });
  });

  it('keeps a restricted export from members and shows it to an owner', async () => {
    const csv = Buffer.from('id,total\n1,10\n');
    const art = await artifact(w, csv, { type: 'text/csv; charset=utf-8', kind: 'data_export' });
    const id = await evidence(w, 'task', ctx.task.id, `artifact:${art}`, sha(csv));
    expect((await preview(w, w.dave, ctx.task.id, live(id))).preview.disposition).toBe(
      'access_lost',
    );
    expect((await preview(w, w.alice, ctx.task.id, live(id))).preview).toMatchObject({
      disposition: 'text',
      text: csv.toString(),
    });
  });

  it('bounds long text', async () => {
    const long = Buffer.from('x'.repeat(70_000));
    const id = await evidence(
      w,
      'task',
      ctx.task.id,
      `artifact:${await artifact(w, long)}`,
      sha(long),
    );
    const got = await preview(w, w.dave, ctx.task.id, live(id));
    expect(got.preview).toMatchObject({ disposition: 'text', truncated: true });
    expect(got.preview.text).toHaveLength(65_536);
  });

  it('refuses a criterion that reads differently, a missing position or an ambiguous address', async () => {
    const body = Buffer.from('ok');
    const id = await evidence(
      w,
      'task',
      ctx.task.id,
      `artifact:${await artifact(w, body)}`,
      sha(body),
    );
    for (const q of [
      { ...live(id, 0), criterion: 'Totals  match' },
      { ...live(id, 0), position: 7 },
      { ...live(id, 0), transitionId: randomUUID() },
      { position: 0, criterion: CRITERIA[0]!, taskVersion: ctx.version },
    ]) {
      const res = await w.dave.get(previewPath(ctx.task.id, q), w.h);
      expect(res.status).toBe(400);
      expect(res.body.code).toBeTruthy();
    }
    await w.dave.get(`${previewPath(ctx.task.id, live(id))}&extra=1`, w.h).expect(400);
  });
});
