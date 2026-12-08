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
  previewWorld,
  reviewed,
  sha,
  write,
  type PreviewWorld,
} from '../support/criterion-preview.js';
import type { Selection } from '../support/artifact-derivatives.js';
import {
  compare,
  editPath,
  open,
  post,
  readRevision,
  saveOk,
  saveStale,
} from '../support/artifact-edits.js';

/**
 * Cowork 22c (ADR-0233): edit text, code, Markdown and HTML evidence as successor revisions. Real
 * PostgreSQL under app_runtime, the native API and real Keycloak principals. Sources are stored as
 * a worker stores them; every open, read, comparison and save goes through a criterion selection.
 */
let w: PreviewWorld;
let t: Awaited<ReturnType<typeof reviewed>>;
beforeAll(async () => {
  w = await previewWorld('artifact-edits');
  t = await reviewed(w, 'Edit the report');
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
const text = (s: string) => sha(Buffer.from(s));

async function fileEvidence(seq: number, path: string, body: string) {
  const v = await write(w, t.run.id, seq, path, body);
  return { ...v, ev: await evidence(w, 'run', t.run.id, `artifact:${v.id}`, v.digest) };
}
async function artifactEvidence(bytes: Buffer, type: string, kind = 'file_content') {
  const id = await artifact(w, bytes, { type, kind, run: t.run.id });
  return { id, ev: await evidence(w, 'run', t.run.id, `artifact:${id}`, sha(bytes)) };
}
const counts = async () =>
  (
    await w.db.su.query<Record<string, number>>(
      `SELECT (SELECT count(*)::int FROM artifacts) AS artifacts,
              (SELECT count(*)::int FROM run_events) AS events,
              (SELECT count(*)::int FROM evidence_records) AS evidence,
              (SELECT count(*)::int FROM task_transitions) AS transitions,
              (SELECT count(*)::int FROM artifact_derivatives) AS derivatives`,
    )
  ).rows[0]!;

describe('successor revisions of reviewed text', () => {
  it('saves a Markdown write as one attributable successor, compares it and reopens both', async () => {
    const original = '# Totals\n\nNorth: 10\nSouth: 12\n';
    const md = await fileEvidence(20, 'docs/report.md', original);
    const before = await counts();

    const doc = await open(w, w.dave, t.task.id, live(md.ev));
    expect(doc).toMatchObject({
      state: 'editable',
      reason: null,
      editableKind: 'markdown',
      name: 'docs/report.md',
      documentId: null,
      canSave: true,
      destination: { taskId: t.task.id, projectId: w.p.analyticsProject },
      head: { revision: 0, kind: 'source', sha256: md.digest, parentRevision: null },
    });
    expect(doc.source).toMatchObject({ kind: 'run_file', seq: 20, sha256: md.digest });
    expect(doc.context).toMatchObject({ citation: 'proposed', evidenceId: md.ev, position: 2 });
    expect((await readRevision(w, w.dave, t.task.id, live(md.ev), 0)).text).toBe(original);

    const edited = '# Totals\n\nNorth: 10\nSouth: 13\nWest: 4\n';
    const saved = await saveOk(
      w,
      w.dave,
      t.task.id,
      live(md.ev),
      {
        content: edited,
        sourceSha256: md.digest,
      },
      0,
    );
    expect(saved).toMatchObject({
      state: 'saved',
      replayed: false,
      revision: {
        revision: 1,
        kind: 'successor',
        parentRevision: 0,
        baseSha256: md.digest,
        sha256: text(edited),
        bytes: Buffer.byteLength(edited),
        authorId: w.ids.dave,
      },
    });
    expect(saved.revision.savedAt).not.toBeNull();

    const after = await open(w, w.dave, t.task.id, live(md.ev));
    expect(after.documentId).toBe(saved.documentId);
    expect(after.head).toMatchObject({ revision: 1, sha256: text(edited) });
    expect(after.revisions.map((r) => r.revision)).toEqual([1, 0]);
    expect((await readRevision(w, w.dave, t.task.id, live(md.ev), 1)).text).toBe(edited);
    expect((await readRevision(w, w.dave, t.task.id, live(md.ev), 0)).text).toBe(original);

    const c = await compare(w, w.dave, t.task.id, live(md.ev), 0, 1);
    expect(c).toMatchObject({ identical: false, base: { revision: 0 }, head: { revision: 1 } });
    expect(c.diff).toMatchObject({ added: 2, removed: 1 });
    const lines = c.diff!.hunks.flatMap((h) => h.lines);
    expect(lines.find((l) => l.op === 'remove')?.text).toBe('South: 12');
    expect(lines.filter((l) => l.op === 'add').map((l) => l.text)).toEqual([
      'South: 13',
      'West: 4',
    ]);
    expect((await compare(w, w.dave, t.task.id, live(md.ev), 1, 1)).identical).toBe(true);

    // Saving wrote no artifact, run event, evidence, transition or derivative; the source and its
    // criterion projection are the reviewed bytes, unchanged.
    expect(await counts()).toEqual(before);
    const p = await preview(w, w.dave, t.task.id, live(md.ev));
    expect(p.preview.observedSha256).toBe(md.digest);
    const stored = await w.db.su.query<{ sha: string }>(
      `SELECT 'sha256:'||encode(sha256(bytes),'hex') AS sha FROM artifacts WHERE id=$1`,
      [md.id],
    );
    expect(stored.rows[0]!.sha).toBe(md.digest);
    // The successor's bytes are only in the edit store, in the source's custody scope.
    const kept = await w.db.su.query(
      `SELECT d.tenant_id::text, d.company_id::text, d.project_id::text, d.task_id::text, r.bytes
         FROM artifact_edit_revisions r JOIN artifact_edit_documents d ON d.id = r.document_id
        WHERE d.id = $1`,
      [saved.documentId],
    );
    expect(kept.rows).toHaveLength(1);
    expect(kept.rows[0]).toMatchObject({
      tenant_id: w.tenant,
      company_id: w.p.company,
      project_id: w.p.analyticsProject,
      task_id: t.task.id,
    });
    expect(Buffer.from(kept.rows[0].bytes).toString()).toBe(edited);
    const elsewhere = await w.db.su.query(
      `SELECT count(*)::int AS n FROM artifacts WHERE sha256 = $1`,
      [text(edited)],
    );
    expect(elsewhere.rows[0].n).toBe(0);
  });

  it('edits code and plain text, and keeps HTML as inert source text', async () => {
    const code = await fileEvidence(21, 'src/main.rs', 'fn main() {}\n');
    expect((await open(w, w.dave, t.task.id, live(code.ev))).editableKind).toBe('code');
    await saveOk(
      w,
      w.dave,
      t.task.id,
      live(code.ev),
      {
        content: 'fn main() {\n    println!("hi");\n}\n',
        sourceSha256: code.digest,
      },
      0,
    );

    const notes = await artifactEvidence(Buffer.from('plain notes\n'), 'text/plain; charset=utf-8');
    expect((await open(w, w.dave, t.task.id, live(notes.ev))).editableKind).toBe('text');

    const html =
      '<html><head><script>fetch("https://x.test")</script></head><body><h1>Hi</h1></body></html>';
    const page = await artifactEvidence(Buffer.from(html), 'text/html; charset=utf-8', 'prototype');
    const doc = await open(w, w.dave, t.task.id, live(page.ev));
    expect(doc).toMatchObject({ state: 'editable', editableKind: 'html' });
    const active = html.replace('<h1>Hi</h1>', '<h1>Hi</h1><img src=x onerror="alert(1)">');
    await saveOk(
      w,
      w.dave,
      t.task.id,
      live(page.ev),
      {
        content: active,
        sourceSha256: sha(Buffer.from(html)),
      },
      0,
    );
    // Returned verbatim as a JSON string, never as HTML: the response is JSON, no-store, nosniff
    // and sandboxed with no sources allowed.
    const res = await w.dave
      .get(editPath(t.task.id, live(page.ev), '/revisions/1'), w.h)
      .expect(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.headers['content-security-policy']).toBe("default-src 'none'; sandbox");
    expect(res.body.text).toBe(active);
  });

  it('keeps two same-name files from distinct revisions as separate documents', async () => {
    const first = await fileEvidence(30, 'docs/plan.md', '# Plan\nstep 1\n');
    const second = await fileEvidence(31, 'docs/plan.md', '# Plan\nstep 1\nstep 2\n');
    const a = await open(w, w.dave, t.task.id, live(first.ev));
    const b = await open(w, w.dave, t.task.id, live(second.ev));
    expect(a.name).toBe(b.name);
    expect(a.source!.sha256).not.toBe(b.source!.sha256);
    const saved = await saveOk(
      w,
      w.dave,
      t.task.id,
      live(first.ev),
      {
        content: '# Plan\nstep 1 (done)\n',
        sourceSha256: first.digest,
      },
      0,
    );
    // The other file keeps its own head and history.
    const other = await open(w, w.dave, t.task.id, live(second.ev));
    expect(other.documentId).toBeNull();
    expect(other.head).toMatchObject({ revision: 0, sha256: second.digest });
    const savedB = await saveOk(
      w,
      w.dave,
      t.task.id,
      live(second.ev),
      {
        content: '# Plan\nstep 2 only\n',
        sourceSha256: second.digest,
      },
      0,
    );
    expect(savedB.documentId).not.toBe(saved.documentId);
    expect(savedB.revision.revision).toBe(1);
    // Revision 1 of each document is its own text.
    expect((await readRevision(w, w.dave, t.task.id, live(first.ev), 1)).text).toBe(
      '# Plan\nstep 1 (done)\n',
    );
    expect((await readRevision(w, w.dave, t.task.id, live(second.ev), 1)).text).toBe(
      '# Plan\nstep 2 only\n',
    );
  });

  it('lets exactly one of two simultaneous saves win and returns the head to the other', async () => {
    const f = await fileEvidence(40, 'notes.txt', 'one\n');
    const q = live(f.ev);
    const [x, y] = await Promise.all([
      post(w, w.dave, t.task.id, q, { content: 'one\ntab A\n', sourceSha256: f.digest }, 0),
      post(w, w.alice, t.task.id, q, { content: 'one\ntab B\n', sourceSha256: f.digest }, 0),
    ]);
    expect([x.status, y.status].sort()).toEqual([201, 412]);
    const won = x.status === 201 ? x : y;
    const lost = x.status === 201 ? y : x;
    expect(lost.body).toMatchObject({
      code: 'artifact_edit_head_changed',
      status: 412,
      head: { revision: 1, sha256: won.body.revision.sha256 },
    });
    expect(lost.headers.etag).toBe('"1"');
    const draft = lost === x ? 'one\ntab A\n' : 'one\ntab B\n';
    expect(lost.body.draftSha256).toBe(text(draft));
    // The loser decides explicitly: compare base→head, then save its draft on top of revision 1.
    const c = await compare(w, w.dave, t.task.id, q, 0, 1);
    expect(c.diff!.added).toBe(1);
    const who = lost === x ? w.dave : w.alice;
    const resolved = await saveOk(
      w,
      who,
      t.task.id,
      q,
      { content: draft, sourceSha256: f.digest },
      1,
    );
    expect(resolved.revision).toMatchObject({ revision: 2, parentRevision: 1 });
    // Saving on a stale head again is refused with the newest head.
    const stale = await saveStale(
      w,
      w.dave,
      t.task.id,
      q,
      {
        content: 'late\n',
        sourceSha256: f.digest,
      },
      1,
    );
    expect(stale.head.revision).toBe(2);
    expect((await open(w, w.dave, t.task.id, q)).revisions.map((r) => r.revision)).toEqual([
      2, 1, 0,
    ]);
  });

  it('replays a lost save and refuses a key reused with different bytes', async () => {
    const f = await fileEvidence(50, 'replay.txt', 'v0\n');
    const q = live(f.ev);
    const key = `save-${randomUUID()}`;
    const first = await saveOk(
      w,
      w.dave,
      t.task.id,
      q,
      { content: 'v1\n', sourceSha256: f.digest },
      0,
      key,
    );
    // Another save moves the head on; the lost reply still replays the original revision.
    await saveOk(w, w.dave, t.task.id, q, { content: 'v2\n', sourceSha256: f.digest }, 1);
    const again = await saveOk(
      w,
      w.dave,
      t.task.id,
      q,
      { content: 'v1\n', sourceSha256: f.digest },
      0,
      key,
    );
    expect(again).toMatchObject({ replayed: true, documentId: first.documentId });
    expect(again.revision).toEqual(first.revision);
    const reused = await post(
      w,
      w.dave,
      t.task.id,
      q,
      {
        content: 'v1 but different\n',
        sourceSha256: f.digest,
      },
      0,
      key,
    ).expect(422);
    expect(reused.body.code).toBe('idempotency_key_reuse');
    const n = await w.db.su.query(
      `SELECT count(*)::int AS n FROM artifact_edit_revisions WHERE document_id = $1`,
      [first.documentId],
    );
    expect(n.rows[0].n).toBe(2);
  });

  it('requires If-Match and a key, refuses unchanged text, oversize and NUL', async () => {
    const f = await fileEvidence(60, 'rules.txt', 'keep\n');
    const q = live(f.ev);
    const path = editPath(t.task.id, q, '/revisions');
    const body = { destinationTaskId: t.task.id, sourceSha256: f.digest, content: 'x\n' };
    const noMatch = await w.dave.post(path, body, { ...w.h, 'Idempotency-Key': randomUUID() });
    expect(noMatch.status).toBe(428);
    const noKey = await w.dave.post(path, body, { ...w.h, 'If-Match': '"0"' });
    expect(noKey.status).toBe(400);
    expect(noKey.body.errors[0].path).toBe('Idempotency-Key');
    const same = await post(
      w,
      w.dave,
      t.task.id,
      q,
      { content: 'keep\n', sourceSha256: f.digest },
      0,
    );
    expect(same.status).toBe(409);
    expect(same.body.code).toBe('artifact_edit_unchanged');
    const big = await post(
      w,
      w.dave,
      t.task.id,
      q,
      {
        content: 'a'.repeat(262_145),
        sourceSha256: f.digest,
      },
      0,
    );
    expect(big.status).toBe(413);
    const nul = await post(
      w,
      w.dave,
      t.task.id,
      q,
      { content: 'a\u0000b', sourceSha256: f.digest },
      0,
    );
    expect(nul.status).toBe(400);
    const extra = await w.dave.post(
      path,
      { ...body, publish: true },
      {
        ...w.h,
        'If-Match': '"0"',
        'Idempotency-Key': randomUUID(),
      },
    );
    expect(extra.status).toBe(400);
    // None of these created a document.
    expect((await open(w, w.dave, t.task.id, q)).documentId).toBeNull();
  });

  it('reports unsupported, oversized and stale sources explicitly', async () => {
    const image = await artifactEvidence(png(2, 2), 'image/png', 'screenshot');
    expect(await open(w, w.dave, t.task.id, live(image.ev))).toMatchObject({
      state: 'unsupported',
      reason: 'not_text',
      canSave: false,
      head: null,
    });
    const savePng = await post(
      w,
      w.dave,
      t.task.id,
      live(image.ev),
      {
        content: 'x',
        sourceSha256: sha(png(2, 2)),
      },
      0,
    );
    expect(savePng.status).toBe(409);
    expect(savePng.body.code).toBe('artifact_edit_unavailable');

    const large = await fileEvidence(70, 'big.txt', 'a'.repeat(262_145));
    expect((await open(w, w.dave, t.task.id, live(large.ev))).state).toBe('oversized');

    const ext = await evidence(w, 'run', t.run.id, 'https://example.test/report', null);
    expect(await open(w, w.dave, t.task.id, live(ext))).toMatchObject({
      state: 'unsupported',
      reason: 'external_source',
    });

    // The live selection of an older task version is stale.
    const f = await fileEvidence(71, 'stale.txt', 's\n');
    const old = { ...live(f.ev), taskVersion: t.version - 1 };
    expect((await open(w, w.dave, t.task.id, old)).state).toBe('stale');
    await w.dave.get(editPath(t.task.id, old, '/revisions/0'), w.h).expect(404);
  });
});

describe('recorded criteria keep their original evidence', () => {
  it('edits recorded evidence while the receipt still resolves to the original digest', async () => {
    const r = await reviewed(w, 'Accepted then edited');
    const v = await write(w, r.run.id, 80, 'final.md', '# Final\n');
    const ev = await evidence(w, 'run', r.run.id, `artifact:${v.id}`, v.digest);
    await accept(w, r.task.id, r.version, {
      reviewedRunId: r.run.id,
      evidenceIds: [ev],
      criterionAssessments: [
        { position: 0, criterion: CRITERIA[0], assessment: 'supported', evidenceIds: [ev] },
        { position: 1, criterion: CRITERIA[1], assessment: 'unassessed' },
        { position: 2, criterion: CRITERIA[2], assessment: 'unassessed' },
      ],
    }).expect(200);
    const transitionId = TaskDetail.parse(
      (await w.alice.get(`/v1/tasks/${r.task.id}`, w.h).expect(200)).body,
    ).acceptance!.transitionId;
    const recorded: Selection = {
      position: 0,
      criterion: CRITERIA[0]!,
      transitionId,
      evidenceId: ev,
    };
    const doc = await open(w, w.dave, r.task.id, recorded);
    expect(doc).toMatchObject({ state: 'editable', context: { citation: 'recorded' } });
    await saveOk(
      w,
      w.dave,
      r.task.id,
      recorded,
      {
        content: '# Final, revised\n',
        sourceSha256: v.digest,
      },
      0,
    );
    const p = await preview(w, w.dave, r.task.id, recorded);
    expect(p.preview.observedSha256).toBe(v.digest);
    expect(p.recordedEvidenceIds).toEqual([ev]);
    const receipt = await w.db.su.query(
      `SELECT content_sha256 FROM task_transition_evidence WHERE transition_id=$1 AND evidence_id=$2`,
      [transitionId, ev],
    );
    expect(receipt.rows[0].content_sha256).toBe(v.digest);
    // The task is still accepted; saving recorded no transition.
    const d = TaskDetail.parse((await w.alice.get(`/v1/tasks/${r.task.id}`, w.h).expect(200)).body);
    expect(d.task.state).toBe('accepted');
    expect(d.acceptance!.transitionId).toBe(transitionId);
  });
});
