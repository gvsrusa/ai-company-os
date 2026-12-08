import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asRuntime } from '../support/db.js';
import {
  CRITERIA,
  evidence,
  memberVersion,
  previewWorld,
  reviewed,
  write,
  type PreviewWorld,
} from '../support/criterion-preview.js';
import type { Selection } from '../support/artifact-derivatives.js';
import {
  draftOk,
  getWb,
  putWb,
  putWbOk,
  restore,
  snapshotOk,
  tab,
  wbPath,
} from '../support/artifact-workbench.js';

/**
 * Cowork 22d security (ADR-0233 addendum): a workbench, its drafts, snapshots and restore
 * receipts are the caller's own, in one project of one tenant; every use re-authorizes the
 * criterion selection, and only people who may change tasks mutate anything.
 */
let w: PreviewWorld;
let a: Awaited<ReturnType<typeof reviewed>>;
let project: string;
let ev: string;
let digest: string;
let tabId: string;
let snapshotId: string;
const live = (evidenceId: string): Selection => ({
  position: 2,
  criterion: CRITERIA[2]!,
  taskVersion: a.version,
  evidenceId,
});

beforeAll(async () => {
  w = await previewWorld('artifact-workbench-sec');
  a = await reviewed(w, 'Task A');
  project = w.p.analyticsProject;
  const v = await write(w, a.run.id, 5, 'a.md', '# A\n');
  ev = await evidence(w, 'run', a.run.id, `artifact:${v.id}`, v.digest);
  digest = v.digest;
  const x = tab({ taskId: a.task.id, selection: live(ev) });
  tabId = x.tabId;
  await putWbOk(w, w.dave, project, 0, { tabs: [x] });
  await draftOk(w, w.dave, project, tabId, 0, '# A, secret draft\n');
  snapshotId = (await snapshotOk(w, w.dave, project, tabId, 0, 'Mine')).snapshotId;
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

describe('who may read and change a workbench', () => {
  it('requires a token and a tenant', async () => {
    expect((await w.api.anon.get(wbPath(project), w.h)).status).toBe(401);
    expect((await w.api.anon.put(wbPath(project), {}, w.h)).status).toBe(401);
    expect(
      (await w.api.anon.post(wbPath(project, `/snapshots/${snapshotId}/restore`), {}, w.h)).status,
    ).toBe(401);
    expect((await w.dave.get(wbPath(project))).status).toBeGreaterThanOrEqual(400);
  });

  it('hides every row from another tenant, whatever tenant header it sends', async () => {
    for (const h of [w.h, { 'X-Tenant-Id': w.other }]) {
      expect((await w.bob.get(wbPath(project), h)).status).toBe(404);
      expect((await w.bob.get(wbPath(project, `/snapshots/${snapshotId}`), h)).status).toBe(404);
      const r = await w.bob.post(
        wbPath(project, `/snapshots/${snapshotId}/restore`),
        { snapshotSha256: digest },
        { ...h, 'If-Match': '"0"', 'Idempotency-Key': randomUUID() },
      );
      expect([403, 404]).toContain(r.status);
    }
    const bobId = (await w.bob.get('/v1/me').expect(200)).body.id as string;
    const seen = await asRuntime(w.db.runtimeUrl, { tenantId: w.other, userId: bobId }, (c) =>
      c.query<Record<string, number>>(
        `SELECT (SELECT count(*)::int FROM artifact_workbenches) AS l,
                (SELECT count(*)::int FROM artifact_workbench_tabs) AS t,
                (SELECT count(*)::int FROM artifact_workbench_drafts) AS d,
                (SELECT count(*)::int FROM artifact_workbench_snapshots) AS s`,
      ),
    );
    expect(seen.rows[0]).toEqual({ l: 0, t: 0, d: 0, s: 0 });
  });

  it('keeps workbenches personal within the tenant (another person sees none of it)', async () => {
    // Alice (owner) has her own empty workbench in the same project.
    expect((await getWb(w, w.alice, project)).tabs).toEqual([]);
    expect((await w.alice.get(wbPath(project, `/snapshots/${snapshotId}`), w.h)).status).toBe(404);
    expect(
      (
        await w.alice.put(
          wbPath(project, `/tabs/${tabId}/draft`),
          { baseRevision: 0, content: 'x' },
          w.h,
        )
      ).status,
    ).toBe(404);
    expect((await w.alice.delete(wbPath(project, `/tabs/${tabId}/draft`), w.h)).status).toBe(404);
    const r = await restore(w, w.alice, project, snapshotId, 0, digest);
    expect(r.status).toBe(404);
    // At the database: the runtime sees only the current person's rows.
    const seen = await asRuntime(
      w.db.runtimeUrl,
      { tenantId: w.tenant, userId: w.ids.alice! },
      (c) =>
        c.query<Record<string, number>>(
          `SELECT (SELECT count(*)::int FROM artifact_workbench_tabs) AS t,
                  (SELECT count(*)::int FROM artifact_workbench_drafts) AS d,
                  (SELECT count(*)::int FROM artifact_workbench_snapshots) AS s`,
        ),
    );
    expect(seen.rows[0]).toEqual({ t: 0, d: 0, s: 0 });
    // Dave's draft is intact.
    expect((await getWb(w, w.dave, project)).tabs[0]!.draft!.text).toBe('# A, secret draft\n');
  });

  it('lets an auditor read a workbench but change nothing', async () => {
    expect((await getWb(w, w.carol, project)).revision).toBe(0);
    const x = tab({ taskId: a.task.id, selection: live(ev) });
    expect((await putWb(w, w.carol, project, 0, { tabs: [x] })).status).toBe(403);
    expect(
      (
        await w.carol.put(
          wbPath(project, `/tabs/${x.tabId}/draft`),
          { baseRevision: 0, content: 'x' },
          w.h,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await w.carol.post(
          wbPath(project, '/snapshots'),
          { tabId: x.tabId, revision: 0, name: 'n' },
          w.h,
        )
      ).status,
    ).toBe(403);
    expect((await restore(w, w.carol, project, snapshotId, 0, digest)).status).toBe(403);
    const rows = await w.db.su.query(
      `SELECT count(*)::int AS n FROM artifact_workbenches WHERE user_id <> $1`,
      [w.ids.dave],
    );
    expect(rows.rows[0].n).toBe(0);
  });

  it('refuses a suspended member, and a restore when access is lost before the effect', async () => {
    await suspend(true);
    try {
      expect([401, 403, 404]).toContain((await w.dave.get(wbPath(project), w.h)).status);
      const r = await restore(w, w.dave, project, snapshotId, 0, digest);
      expect([401, 403, 404]).toContain(r.status);
    } finally {
      await suspend(false);
    }
    const n = await w.db.su.query(
      `SELECT count(*)::int AS n FROM artifact_workbench_restores WHERE snapshot_id = $1`,
      [snapshotId],
    );
    expect(n.rows[0].n).toBe(0);
  });
});

describe('what may be addressed', () => {
  it('refuses a tab whose task is in another project, an unknown project or task', async () => {
    const wb = await getWb(w, w.dave, w.p.commerceProject);
    const x = tab({ taskId: a.task.id, selection: live(ev) });
    const other = await putWb(w, w.dave, w.p.commerceProject, wb.revision, { tabs: [x] });
    expect(other.status).toBe(409);
    expect(other.body.code).toBe('artifact_workbench_tab_unavailable');
    expect((await w.dave.get(wbPath(randomUUID()), w.h)).status).toBe(404);
    const cur = await getWb(w, w.dave, project);
    const unknown = await putWb(w, w.dave, project, cur.revision, {
      tabs: [
        ...cur.tabs.map((t) => tab({ ...t, selection: t.selection as Selection })),
        tab({ taskId: randomUUID(), selection: live(ev) }),
      ],
    });
    expect(unknown.status).toBe(404);
    // Evidence the task does not cite cannot be opened in a tab.
    const stranger = await putWb(w, w.dave, project, cur.revision, {
      tabs: [
        ...cur.tabs.map((t) => tab({ ...t, selection: t.selection as Selection })),
        tab({ taskId: a.task.id, selection: live(randomUUID()) }),
      ],
    });
    expect([404, 409]).toContain(stranger.status);
    // The snapshot is not reachable through another project's path.
    expect(
      (await w.dave.get(wbPath(w.p.commerceProject, `/snapshots/${snapshotId}`), w.h)).status,
    ).toBe(404);
    expect((await getWb(w, w.dave, project)).revision).toBe(cur.revision);
  });

  it('refuses a restore that confirms other bytes, or lacks If-Match or a key', async () => {
    const wrong = await restore(w, w.dave, project, snapshotId, 0, `sha256:${'0'.repeat(64)}`);
    expect(wrong.status).toBe(409);
    expect(wrong.body.code).toBe('artifact_workbench_snapshot_mismatch');
    const path = wbPath(project, `/snapshots/${snapshotId}/restore`);
    const noMatch = await w.dave.post(
      path,
      { snapshotSha256: digest },
      { ...w.h, 'Idempotency-Key': randomUUID() },
    );
    expect(noMatch.status).toBe(428);
    const noKey = await w.dave.post(
      path,
      { snapshotSha256: digest },
      { ...w.h, 'If-Match': '"0"' },
    );
    expect(noKey.status).toBe(400);
    const extra = await w.dave.post(
      path,
      { snapshotSha256: digest, publish: true },
      { ...w.h, 'If-Match': '"0"', 'Idempotency-Key': randomUUID() },
    );
    expect(extra.status).toBe(400);
  });

  it('gives app_runtime no way to rewrite snapshots or receipts, or to act for another person', async () => {
    const r = await asRuntime(
      w.db.runtimeUrl,
      { tenantId: w.tenant, userId: w.ids.dave! },
      async (c) => {
        const out: string[] = [];
        for (const sql of [
          `UPDATE artifact_workbench_snapshots SET sha256 = source_sha256`,
          `DELETE FROM artifact_workbench_snapshots`,
          `UPDATE artifact_workbench_restores SET outcome = 'unchanged'`,
          `DELETE FROM artifact_workbench_restores`,
          `UPDATE artifact_workbench_tabs SET source_sha256 = source_sha256`,
          `UPDATE artifact_workbench_drafts SET user_id = '${w.ids.alice}'`,
          `INSERT INTO artifact_workbenches (tenant_id, company_id, project_id, user_id)
             VALUES ('${w.tenant}', '${w.p.company}', '${w.p.commerceProject}', '${w.ids.alice}')`,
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
    expect(r).toEqual(['42501', '42501', '42501', '42501', '42501', '42501', '42501']);
  });
});
