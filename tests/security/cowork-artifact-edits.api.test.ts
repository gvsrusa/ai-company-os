import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asRuntime } from '../support/db.js';
import {
  artifact,
  CRITERIA,
  evidence,
  memberVersion,
  previewWorld,
  reviewed,
  sha,
  write,
  type PreviewWorld,
} from '../support/criterion-preview.js';
import type { Selection } from '../support/artifact-derivatives.js';
import { editPath, open, post, readRevision, saveOk } from '../support/artifact-edits.js';

/**
 * Cowork 22c security (ADR-0233): successor edits are opened, read and saved only through a
 * criterion selection the caller may read now, and saved only into a destination the caller may
 * write. Source read and destination write are checked independently on every request.
 */
let w: PreviewWorld;
let a: Awaited<ReturnType<typeof reviewed>>;
let b: Awaited<ReturnType<typeof reviewed>>;
let fileA: { id: string; digest: string; ev: string };
let bEv: string;
const liveA = (evidenceId: string): Selection => ({
  position: 2,
  criterion: CRITERIA[2]!,
  taskVersion: a.version,
  evidenceId,
});

beforeAll(async () => {
  w = await previewWorld('artifact-edits-sec');
  a = await reviewed(w, 'Task A');
  b = await reviewed(w, 'Task B');
  const v = await write(w, a.run.id, 5, 'a.md', '# A\n');
  fileA = { ...v, ev: await evidence(w, 'run', a.run.id, `artifact:${v.id}`, v.digest) };
  const body = Buffer.from('task b evidence');
  bEv = await evidence(w, 'task', b.task.id, `artifact:${await artifact(w, body)}`, sha(body));
}, 180_000);
afterAll(async () => {
  await w?.api.close();
  await w?.db.drop();
});

const suspend = async (on: boolean) =>
  w.alice
    .post(
      `/v1/tenants/${w.tenant}/members/${w.ids.dave}/${on ? 'suspension' : 'reinstatement'}`,
      { reason: on ? 'Away' : 'Back' },
      { 'If-Match': `"${await memberVersion(w, w.ids.dave!)}"` },
    )
    .expect(200);

describe('who may open, read and save', () => {
  it('requires a token and a tenant', async () => {
    const path = editPath(a.task.id, liveA(fileA.ev));
    expect((await w.api.anon.get(path, w.h)).status).toBe(401);
    expect(
      (await w.api.anon.post(editPath(a.task.id, liveA(fileA.ev), '/revisions'), {}, w.h)).status,
    ).toBe(401);
    expect((await w.dave.get(path)).status).toBeGreaterThanOrEqual(400);
  });

  it('hides edit documents from another tenant, whatever tenant header it sends', async () => {
    const saved = await saveOk(
      w,
      w.dave,
      a.task.id,
      liveA(fileA.ev),
      {
        content: '# A edited\n',
        sourceSha256: fileA.digest,
      },
      0,
    );
    for (const h of [w.h, { 'X-Tenant-Id': w.other }]) {
      expect((await w.bob.get(editPath(a.task.id, liveA(fileA.ev)), h)).status).toBe(404);
      expect(
        (await w.bob.get(editPath(a.task.id, liveA(fileA.ev), '/revisions/1'), h)).status,
      ).toBe(404);
      const res = await w.bob.post(
        editPath(a.task.id, liveA(fileA.ev), '/revisions'),
        { destinationTaskId: a.task.id, sourceSha256: fileA.digest, content: 'x' },
        { ...h, 'If-Match': '"1"', 'Idempotency-Key': randomUUID() },
      );
      expect([403, 404]).toContain(res.status);
    }
    const bobId = (await w.bob.get('/v1/me').expect(200)).body.id as string;
    const seen = await asRuntime(w.db.runtimeUrl, { tenantId: w.other, userId: bobId }, (c) =>
      c.query<{ d: number; r: number }>(
        `SELECT (SELECT count(*)::int FROM artifact_edit_documents) AS d,
                (SELECT count(*)::int FROM artifact_edit_revisions) AS r`,
      ),
    );
    expect(seen.rows[0]).toEqual({ d: 0, r: 0 });
    expect(saved.revision.revision).toBe(1);
  });

  it('opens read-only for a source-only reader (auditor) and refuses the auditor a save', async () => {
    const v = await write(w, a.run.id, 6, 'audit.md', 'x\n');
    const ev = await evidence(w, 'run', a.run.id, `artifact:${v.id}`, v.digest);
    const doc = await open(w, w.carol, a.task.id, liveA(ev));
    expect(doc).toMatchObject({
      state: 'read_only',
      reason: 'destination_read_only',
      canSave: false,
      editableKind: 'markdown',
    });
    expect((await readRevision(w, w.carol, a.task.id, liveA(ev), 0)).text).toBe('x\n');
    const res = await post(
      w,
      w.carol,
      a.task.id,
      liveA(ev),
      {
        content: 'y\n',
        sourceSha256: v.digest,
      },
      0,
    );
    expect(res.status).toBe(403);
    const rows = await w.db.su.query(
      `SELECT count(*)::int AS n FROM artifact_edit_documents WHERE artifact_id = $1`,
      [v.id],
    );
    expect(rows.rows[0].n).toBe(0);
    // A member's successor is readable by the auditor, still read-only.
    await saveOk(w, w.dave, a.task.id, liveA(ev), { content: 'y\n', sourceSha256: v.digest }, 0);
    expect((await readRevision(w, w.carol, a.task.id, liveA(ev), 1)).text).toBe('y\n');
  });

  it('denies a source the caller may not read even though the destination is writable', async () => {
    const bytes = Buffer.from('id,email\n1,a@example.test\n');
    const id = await artifact(w, bytes, { type: 'text/csv; charset=utf-8', kind: 'data_export' });
    const ev = await evidence(w, 'task', a.task.id, `artifact:${id}`, sha(bytes));
    // The owner may read the export, so the owner may edit it.
    expect((await open(w, w.alice, a.task.id, liveA(ev))).state).toBe('editable');
    await saveOk(
      w,
      w.alice,
      a.task.id,
      liveA(ev),
      {
        content: 'id,email\n1,redacted\n',
        sourceSha256: sha(bytes),
      },
      0,
    );
    // The member may write the task but not read this source: no document, revision or save.
    expect(await open(w, w.dave, a.task.id, liveA(ev))).toMatchObject({
      state: 'inaccessible',
      reason: 'denied',
      source: null,
      documentId: null,
      revisions: [],
    });
    await w.dave.get(editPath(a.task.id, liveA(ev), '/revisions/1'), w.h).expect(404);
    await w.dave.get(editPath(a.task.id, liveA(ev), '/revisions/0'), w.h).expect(404);
    const res = await post(
      w,
      w.dave,
      a.task.id,
      liveA(ev),
      {
        content: 'x',
        sourceSha256: sha(bytes),
      },
      1,
    );
    expect(res.status).toBe(403);
  });

  it('refuses a save when access is revoked between opening and saving', async () => {
    const v = await write(w, a.run.id, 7, 'revoke.md', 'r\n');
    const ev = await evidence(w, 'run', a.run.id, `artifact:${v.id}`, v.digest);
    expect((await open(w, w.dave, a.task.id, liveA(ev))).state).toBe('editable');
    await suspend(true);
    try {
      const res = await post(
        w,
        w.dave,
        a.task.id,
        liveA(ev),
        {
          content: 'r2\n',
          sourceSha256: v.digest,
        },
        0,
      );
      expect([401, 403, 404]).toContain(res.status);
      expect([401, 403, 404]).toContain(
        (await w.dave.get(editPath(a.task.id, liveA(ev)), w.h)).status,
      );
    } finally {
      await suspend(false);
    }
    const rows = await w.db.su.query(
      `SELECT count(*)::int AS n FROM artifact_edit_documents WHERE artifact_id = $1`,
      [v.id],
    );
    expect(rows.rows[0].n).toBe(0);
    // Reinstated, the same save goes through.
    await saveOk(w, w.dave, a.task.id, liveA(ev), { content: 'r2\n', sourceSha256: v.digest }, 0);
  });
});

describe('what may be addressed', () => {
  it('refuses a wrong destination and a source revision other than the one opened', async () => {
    const v = await write(w, a.run.id, 8, 'dest.md', 'd\n');
    const ev = await evidence(w, 'run', a.run.id, `artifact:${v.id}`, v.digest);
    for (const destinationTaskId of [b.task.id, randomUUID()]) {
      const res = await post(
        w,
        w.dave,
        a.task.id,
        liveA(ev),
        {
          content: 'd2\n',
          sourceSha256: v.digest,
          destinationTaskId,
        },
        0,
      );
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('artifact_edit_destination_mismatch');
    }
    const wrongSource = await post(
      w,
      w.dave,
      a.task.id,
      liveA(ev),
      {
        content: 'd2\n',
        sourceSha256: fileA.digest,
      },
      0,
    );
    expect(wrongSource.status).toBe(409);
    expect(wrongSource.body.code).toBe('artifact_edit_unavailable');
    const rows = await w.db.su.query(
      `SELECT count(*)::int AS n FROM artifact_edit_documents WHERE artifact_id = $1`,
      [v.id],
    );
    expect(rows.rows[0].n).toBe(0);
  });

  it('refuses evidence of another task, unknown evidence and a mixed task scope', async () => {
    await w.dave.get(editPath(a.task.id, liveA(bEv)), w.h).expect(404);
    await w.dave.get(editPath(a.task.id, liveA(randomUUID())), w.h).expect(404);
    const mixed = await post(
      w,
      w.dave,
      b.task.id,
      { ...liveA(fileA.ev), taskVersion: b.version },
      {
        content: 'mixed\n',
        sourceSha256: fileA.digest,
      },
      0,
    );
    expect(mixed.status).toBe(404);
  });

  it('serves revisions only of the selection’s own document', async () => {
    const one = await write(w, a.run.id, 9, 'one.md', '1\n');
    const two = await write(w, a.run.id, 10, 'two.md', '2\n');
    const evOne = await evidence(w, 'run', a.run.id, `artifact:${one.id}`, one.digest);
    const evTwo = await evidence(w, 'run', a.run.id, `artifact:${two.id}`, two.digest);
    await saveOk(
      w,
      w.dave,
      a.task.id,
      liveA(evOne),
      { content: '1b\n', sourceSha256: one.digest },
      0,
    );
    // Document two has no revision 1, whatever exists elsewhere.
    await w.dave.get(editPath(a.task.id, liveA(evTwo), '/revisions/1'), w.h).expect(404);
    await w.dave.get(editPath(a.task.id, liveA(evOne), '/revisions/2'), w.h).expect(404);
    const bad = await w.dave.get(editPath(a.task.id, liveA(evOne), '/revisions/01'), w.h);
    expect(bad.status).toBe(400);
    const extra = await w.dave.get(
      editPath(a.task.id, liveA(evOne), '', { documentId: randomUUID() }),
      w.h,
    );
    expect(extra.status).toBe(400);
  });

  it('gives app_runtime no way to rewrite or delete saved revisions', async () => {
    const r = await asRuntime(
      w.db.runtimeUrl,
      { tenantId: w.tenant, userId: w.ids.alice! },
      async (c) => {
        const out: string[] = [];
        for (const sql of [
          `UPDATE artifact_edit_revisions SET bytes = 'x'::bytea`,
          `DELETE FROM artifact_edit_revisions`,
          `DELETE FROM artifact_edit_documents`,
          `UPDATE artifact_edit_documents SET source_sha256 = head_sha256`,
        ]) {
          try {
            await c.query('SAVEPOINT s');
            await c.query(sql);
            out.push('allowed');
          } catch (e) {
            out.push((e as { code?: string }).code ?? 'error');
            await c.query('ROLLBACK TO SAVEPOINT s');
          }
        }
        return out;
      },
    );
    expect(r).toEqual(['42501', '42501', '42501', '42501']);
  });
});
