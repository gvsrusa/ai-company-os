import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TaskDetail } from '@aicos/contracts';
import {
  accept,
  artifact,
  CRITERIA,
  evidence,
  memberVersion,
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
 * Cowork 22a security: the criterion-evidence projection and its PNG bytes are read under the
 * caller's own tenant membership, only for evidence admissible to the addressed task (live) or
 * recorded for the addressed criterion of the addressed task's receipt (historical), and every
 * byte read is reauthorized. Previews never mutate; the auditor and independent-review checks on
 * acceptance are unchanged.
 */
let w: PreviewWorld;
let a: Awaited<ReturnType<typeof reviewed>>;
let b: Awaited<ReturnType<typeof reviewed>>;
let image: Buffer;
let pngEv: string;
let diffEv: string;
let bEv: string;
let transitionB: string;
const liveA = (evidenceId: string, extra: Record<string, unknown> = {}) => ({
  position: 2,
  criterion: CRITERIA[2]!,
  taskVersion: a.version,
  evidenceId,
  ...extra,
});

beforeAll(async () => {
  w = await previewWorld('criterion-preview-sec');
  a = await reviewed(w, 'Task A');
  b = await reviewed(w, 'Task B');
  image = png(2, 2);
  const art = await artifact(w, image, { run: a.run.id, type: 'image/png', kind: 'screenshot' });
  pngEv = await evidence(w, 'run', a.run.id, `artifact:${art}`, sha(image));
  const v = await write(w, a.run.id, 5, 'a.txt', 'one\n');
  diffEv = await evidence(w, 'run', a.run.id, `artifact:${v.id}`, v.digest);
  const body = Buffer.from('task b evidence');
  bEv = await evidence(w, 'task', b.task.id, `artifact:${await artifact(w, body)}`, sha(body));
  await accept(w, b.task.id, b.version, {
    reviewedRunId: b.run.id,
    evidenceIds: [bEv],
    criterionAssessments: [
      { position: 0, criterion: CRITERIA[0], assessment: 'supported', evidenceIds: [bEv] },
      { position: 1, criterion: CRITERIA[1], assessment: 'unassessed' },
      { position: 2, criterion: CRITERIA[2], assessment: 'unassessed' },
    ],
  }).expect(200);
  transitionB = TaskDetail.parse(
    (await w.alice.get(`/v1/tasks/${b.task.id}`, w.h).expect(200)).body,
  ).acceptance!.transitionId;
}, 180_000);
afterAll(async () => {
  await w?.api.close();
  await w?.db.drop();
});

describe('who may read', () => {
  it('requires a token and a tenant', async () => {
    const path = previewPath(a.task.id, liveA(pngEv));
    expect((await w.api.anon.get(path, w.h)).status).toBe(401);
    expect((await w.dave.get(path)).status).toBeGreaterThanOrEqual(400);
  });

  it('hides the task from another tenant, whatever tenant header it sends', async () => {
    const path = previewPath(a.task.id, liveA(pngEv));
    expect((await w.bob.get(path, w.h)).status).toBe(404);
    expect((await w.bob.get(path, { 'X-Tenant-Id': w.other })).status).toBe(404);
    const bytes = previewPath(a.task.id, liveA(pngEv, { sha256: sha(image) }), true);
    expect((await w.bob.get(bytes, w.h)).status).toBe(404);
    expect((await w.bob.get(bytes, { 'X-Tenant-Id': w.other })).status).toBe(404);
  });

  it('lets the auditor read previews but not accept', async () => {
    const got = await preview(w, w.carol, a.task.id, liveA(pngEv));
    expect(got.preview.disposition).toBe('png');
    await accept(w, a.task.id, a.version, { noEvidenceCited: true }, w.carol).expect(403);
    // The task's creator still cannot accept their own work (independent review).
    await accept(w, a.task.id, a.version, { noEvidenceCited: true }, w.alice).expect(403);
    expect(
      (
        await w.db.su.query(
          `SELECT 1 FROM task_transitions WHERE task_id=$1 AND to_state='accepted'`,
          [a.task.id],
        )
      ).rowCount,
    ).toBe(0);
  });

  it('refuses byte reads once access is revoked between metadata and bytes', async () => {
    const meta = await preview(w, w.dave, a.task.id, liveA(pngEv));
    expect(meta.preview.observedSha256).toBe(sha(image));
    const bytes = previewPath(
      a.task.id,
      liveA(pngEv, { sha256: meta.preview.observedSha256 }),
      true,
    );
    await w.dave.get(bytes, w.h).expect(200);
    await w.alice
      .post(
        `/v1/tenants/${w.tenant}/members/${w.ids.dave}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await memberVersion(w, w.ids.dave!)}"` },
      )
      .expect(200);
    expect([403, 404]).toContain((await w.dave.get(bytes, w.h)).status);
    expect([403, 404]).toContain(
      (await w.dave.get(previewPath(a.task.id, liveA(pngEv)), w.h)).status,
    );
    await w.alice
      .post(
        `/v1/tenants/${w.tenant}/members/${w.ids.dave}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${await memberVersion(w, w.ids.dave!)}"` },
      )
      .expect(200);
    await w.dave.get(bytes, w.h).expect(200);
  });
});

describe('what may be addressed', () => {
  it('refuses evidence of another task, another tenant or none at all', async () => {
    // Task B's evidence addressed through task A, and task A's run evidence through task B.
    await w.dave.get(previewPath(a.task.id, liveA(bEv)), w.h).expect(404);
    await w.dave
      .get(
        previewPath(b.task.id, {
          position: 2,
          criterion: CRITERIA[2]!,
          taskVersion: b.version + 1,
          evidenceId: diffEv,
        }),
        w.h,
      )
      .expect(404);
    await w.dave.get(previewPath(a.task.id, liveA(randomUUID())), w.h).expect(404);
    const bh = { 'X-Tenant-Id': w.other };
    const company = (
      await w.bob
        .post(`/v1/tenants/${w.other}/companies`, { slug: 'other', name: 'Other' }, bh)
        .expect(201)
    ).body.id as string;
    const project = (
      await w.bob
        .post(`/v1/companies/${company}/projects`, { slug: 'theirs', name: 'Theirs' }, bh)
        .expect(201)
    ).body.id as string;
    const theirTask = (
      await w.bob.post(`/v1/projects/${project}/tasks`, { title: 'Theirs' }, bh).expect(201)
    ).body.id as string;
    const foreign = await w.db.su.query<{ id: string }>(
      `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, summary, verifier_id)
       VALUES ($1, $2, 'task', $3, 'run_artifact', 'x', '{}', $4) RETURNING id`,
      [w.other, company, theirTask, w.ids.alice],
    );
    await w.dave.get(previewPath(a.task.id, liveA(foreign.rows[0]!.id)), w.h).expect(404);
  });

  it('refuses a transition of another task and evidence recorded for a sibling criterion', async () => {
    await w.dave
      .get(
        previewPath(a.task.id, {
          position: 0,
          criterion: CRITERIA[0]!,
          transitionId: transitionB,
          evidenceId: bEv,
        }),
        w.h,
      )
      .expect(404);
    await w.dave
      .get(
        previewPath(b.task.id, {
          position: 1,
          criterion: CRITERIA[1]!,
          transitionId: transitionB,
          evidenceId: bEv,
        }),
        w.h,
      )
      .expect(404);
    const ok = await preview(w, w.dave, b.task.id, {
      position: 0,
      criterion: CRITERIA[0]!,
      transitionId: transitionB,
      evidenceId: bEv,
    });
    expect(ok.preview.disposition).toBe('text');
  });

  it('serves bytes only for a verified PNG and the digest the reader showed', async () => {
    await w.dave
      .get(previewPath(a.task.id, liveA(pngEv, { sha256: sha(Buffer.from('x')) }), true), w.h)
      .expect(404);
    const v = await preview(w, w.dave, a.task.id, liveA(diffEv));
    expect(v.preview.disposition).toBe('diff');
    await w.dave
      .get(previewPath(a.task.id, liveA(diffEv, { sha256: v.preview.observedSha256 }), true), w.h)
      .expect(404);
    await w.dave
      .get(
        previewPath(
          a.task.id,
          liveA(pngEv, { taskVersion: a.version + 1, sha256: sha(image) }),
          true,
        ),
        w.h,
      )
      .expect(404);
  });

  it('never writes: previews leave transitions, receipts and evidence unchanged', async () => {
    const count = async () =>
      (
        await w.db.su.query<{ n: string }>(
          `SELECT (SELECT count(*) FROM task_transitions) + (SELECT count(*) FROM task_acceptance_receipts)
                + (SELECT count(*) FROM evidence_records) + (SELECT count(*) FROM task_acceptance_criterion_evidence) AS n`,
        )
      ).rows[0]!.n;
    const before = await count();
    await preview(w, w.dave, a.task.id, liveA(pngEv));
    await preview(w, w.carol, b.task.id, {
      position: 0,
      criterion: CRITERIA[0]!,
      transitionId: transitionB,
      evidenceId: bEv,
    });
    expect(await count()).toBe(before);
  });
});
