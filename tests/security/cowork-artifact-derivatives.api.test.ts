import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TaskDetail } from '@aicos/contracts';
import { asRuntime } from '../support/db.js';
import {
  accept,
  artifact,
  CRITERIA,
  evidence,
  memberVersion,
  png,
  previewWorld,
  reviewed,
  sha,
  write,
  type PreviewWorld,
} from '../support/criterion-preview.js';
import {
  derivativePath,
  readPage,
  render,
  status,
  type Selection,
} from '../support/artifact-derivatives.js';

/**
 * Cowork 22b security (ADR-0233): derivatives are requested and read only through a criterion
 * selection the caller may read now. Every render, status and page read re-resolves the selection;
 * auditors read but never render; another tenant, a mixed same-tenant scope, a stale or sibling
 * selection, a restricted export and access revoked between the manifest and a page all fail.
 */
let w: PreviewWorld;
let a: Awaited<ReturnType<typeof reviewed>>;
let b: Awaited<ReturnType<typeof reviewed>>;
let image: Buffer;
let pngEv: string;
let textEv: string;
let bEv: string;
let transitionB: string;
const liveA = (evidenceId: string, extra: Partial<Selection> = {}): Selection => ({
  position: 2,
  criterion: CRITERIA[2]!,
  taskVersion: a.version,
  evidenceId,
  ...extra,
});

beforeAll(async () => {
  w = await previewWorld('artifact-derivatives-sec');
  a = await reviewed(w, 'Task A');
  b = await reviewed(w, 'Task B');
  image = png(3, 3);
  const art = await artifact(w, image, { run: a.run.id, type: 'image/png', kind: 'screenshot' });
  pngEv = await evidence(w, 'run', a.run.id, `artifact:${art}`, sha(image));
  const v = await write(w, a.run.id, 5, 'a.md', '# A\n');
  textEv = await evidence(w, 'run', a.run.id, `artifact:${v.id}`, v.digest);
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

describe('who may render and read', () => {
  it('requires a token and a tenant', async () => {
    const path = derivativePath(a.task.id, liveA(pngEv));
    expect((await w.api.anon.get(path, w.h)).status).toBe(401);
    expect((await w.api.anon.post(path, undefined, w.h)).status).toBe(401);
    expect((await w.dave.get(path)).status).toBeGreaterThanOrEqual(400);
  });

  it('hides derivatives from another tenant, whatever tenant header it sends', async () => {
    const d = await render(w, w.dave, a.task.id, liveA(pngEv));
    const page = derivativePath(a.task.id, liveA(pngEv, { sha256: d.pages[0]!.sha256 }), 0);
    for (const h of [w.h, { 'X-Tenant-Id': w.other }]) {
      expect((await w.bob.get(derivativePath(a.task.id, liveA(pngEv)), h)).status).toBe(404);
      expect((await w.bob.post(derivativePath(a.task.id, liveA(pngEv)), undefined, h)).status).toBe(
        404,
      );
      expect((await w.bob.get(page, h)).status).toBe(404);
    }
    // Row-level security: under the other tenant's context the rows do not exist.
    const bobId = (await w.bob.get('/v1/me').expect(200)).body.id as string;
    const seen = await asRuntime(w.db.runtimeUrl, { tenantId: w.other, userId: bobId }, (c) =>
      c.query<{ n: number }>(`SELECT count(*)::int AS n FROM artifact_derivatives`),
    );
    expect(seen.rows[0]!.n).toBe(0);
  });

  it('lets the auditor read derivatives but not render them', async () => {
    const fresh = await write(w, a.run.id, 6, 'auditor.md', 'x\n');
    const ev = await evidence(w, 'run', a.run.id, `artifact:${fresh.id}`, fresh.digest);
    await w.carol.post(derivativePath(a.task.id, liveA(ev)), undefined, w.h).expect(403);
    expect((await status(w, w.carol, a.task.id, liveA(ev))).state).toBe('not_requested');
    const d = await render(w, w.dave, a.task.id, liveA(ev));
    const page = await readPage(
      w,
      w.carol,
      a.task.id,
      liveA(ev, { sha256: d.pages[0]!.sha256 }),
      0,
    );
    expect(page.text).toBe('x\n');
    expect(
      (
        await w.db.su.query(`SELECT requested_by::text FROM artifact_derivatives WHERE id=$1`, [
          d.derivativeId,
        ])
      ).rows[0]!.requested_by,
    ).toBe(w.ids.dave);
  });

  it('refuses page reads once access is revoked between manifest and page', async () => {
    const d = await render(w, w.dave, a.task.id, liveA(textEv));
    const page = derivativePath(a.task.id, liveA(textEv, { sha256: d.pages[0]!.sha256 }), 0);
    await w.dave.get(page, w.h).expect(200);
    await w.alice
      .post(
        `/v1/tenants/${w.tenant}/members/${w.ids.dave}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await memberVersion(w, w.ids.dave!)}"` },
      )
      .expect(200);
    expect([403, 404]).toContain((await w.dave.get(page, w.h)).status);
    expect([403, 404]).toContain(
      (await w.dave.post(derivativePath(a.task.id, liveA(textEv)), undefined, w.h)).status,
    );
    await w.alice
      .post(
        `/v1/tenants/${w.tenant}/members/${w.ids.dave}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${await memberVersion(w, w.ids.dave!)}"` },
      )
      .expect(200);
    await w.dave.get(page, w.h).expect(200);
  });

  it('denies a restricted export to a member, as the artifact read does', async () => {
    const bytes = Buffer.from('id,email\n1,a@example.test\n');
    const id = await artifact(w, bytes, { type: 'text/csv; charset=utf-8', kind: 'data_export' });
    const ev = await evidence(w, 'task', a.task.id, `artifact:${id}`, sha(bytes));
    const d = await render(w, w.dave, a.task.id, liveA(ev));
    expect(d).toMatchObject({ state: 'denied', reason: 'access_lost', source: null, pages: [] });
    // An owner may read the export, so an owner may derive it.
    expect((await render(w, w.alice, a.task.id, liveA(ev))).state).toBe('available');
    // Dave still cannot read the owner's derivative pages.
    const owner = await status(w, w.alice, a.task.id, liveA(ev));
    await w.dave
      .get(derivativePath(a.task.id, liveA(ev, { sha256: owner.pages[0]!.sha256 }), 0), w.h)
      .expect(404);
  });
});

describe('what may be addressed', () => {
  it('refuses evidence of another task, a transition of another task and sibling evidence', async () => {
    await w.dave.post(derivativePath(a.task.id, liveA(bEv)), undefined, w.h).expect(404);
    await w.dave.post(derivativePath(a.task.id, liveA(randomUUID())), undefined, w.h).expect(404);
    await w.dave
      .get(
        derivativePath(a.task.id, {
          position: 0,
          criterion: CRITERIA[0]!,
          transitionId: transitionB,
          evidenceId: bEv,
        }),
        w.h,
      )
      .expect(404);
    // bEv was recorded for criterion 0 only: not for its identical-text sibling at position 1.
    await w.dave
      .post(
        derivativePath(b.task.id, {
          position: 1,
          criterion: CRITERIA[1]!,
          transitionId: transitionB,
          evidenceId: bEv,
        }),
        undefined,
        w.h,
      )
      .expect(404);
  });

  it('checks the criterion text and the task version', async () => {
    const bad = await w.dave.post(
      derivativePath(a.task.id, liveA(pngEv, { criterion: 'Something else' })),
      undefined,
      w.h,
    );
    expect(bad.status).toBe(400);
    const stale = await render(w, w.dave, a.task.id, liveA(pngEv, { taskVersion: a.version + 1 }));
    expect(stale).toMatchObject({ state: 'stale', source: null, derivativeId: null });
    expect(
      (
        await w.dave.post(
          derivativePath(a.task.id, { position: 2, criterion: 'x' }),
          undefined,
          w.h,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await w.dave.post(
          `/v1/tasks/${a.task.id}/artifact-derivatives?position=0&criterion=a&taskVersion=1&evidenceId=${pngEv}&extra=1`,
          undefined,
          w.h,
        )
      ).status,
    ).toBe(400);
  });

  it('serves a page only for the digest the manifest showed and only from this selection', async () => {
    const d = await render(w, w.dave, a.task.id, liveA(pngEv));
    const digest = d.pages[0]!.sha256;
    await w.dave
      .get(derivativePath(a.task.id, liveA(pngEv, { sha256: sha(Buffer.from('x')) }), 0), w.h)
      .expect(404);
    await w.dave
      .get(derivativePath(a.task.id, liveA(pngEv, { sha256: digest }), 7), w.h)
      .expect(404);
    expect(
      (await w.dave.get(derivativePath(a.task.id, liveA(pngEv, { sha256: digest }), 900), w.h))
        .status,
    ).toBe(400);
    // The same output digest through another task's selection is not a lookup key.
    await w.dave
      .get(
        derivativePath(
          b.task.id,
          {
            position: 0,
            criterion: CRITERIA[0]!,
            transitionId: transitionB,
            evidenceId: bEv,
            sha256: digest,
          },
          0,
        ),
        w.h,
      )
      .expect(404);
    // Bytes changed behind the manifest are not served.
    await w.db.su.query(
      `UPDATE artifact_derivative_pages SET bytes = $2, size_bytes = $3 WHERE derivative_id = $1`,
      [d.derivativeId, png(1, 1), png(1, 1).length],
    );
    await w.dave
      .get(derivativePath(a.task.id, liveA(pngEv, { sha256: digest }), 0), w.h)
      .expect(404);
    await w.dave
      .get(derivativePath(a.task.id, liveA(pngEv, { sha256: digest }), 0, true), w.h)
      .expect(404);
  });

  it('gives app_runtime no way to forge outputs or erase disposal receipts', async () => {
    const d = await render(w, w.dave, a.task.id, liveA(textEv));
    const attempt = (sql: string) =>
      asRuntime(w.db.runtimeUrl, { tenantId: w.tenant, userId: w.ids.dave! }, (c) =>
        c.query(sql, [d.derivativeId]),
      ).then(
        () => 'ok',
        (e: { code?: string }) => e.code,
      );
    expect(
      await attempt(`UPDATE artifact_derivatives SET output_sha256 = source_sha256 WHERE id = $1`),
    ).toBe('42501');
    expect(
      await attempt(
        `UPDATE artifact_derivative_pages SET sha256 = sha256 WHERE derivative_id = $1`,
      ),
    ).toBe('42501');
    expect(
      await attempt(`DELETE FROM artifact_derivative_disposals WHERE derivative_id = $1`),
    ).toBe('42501');
    expect(
      await attempt(`DELETE FROM artifact_renderer_retirements WHERE $1::uuid IS NOT NULL`),
    ).toBe('42501');
  });
});
