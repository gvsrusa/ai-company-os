import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TaskDetail } from '@aicos/contracts';
import {
  accept,
  CRITERIA,
  evidence,
  preview,
  previewWorld,
  reviewed,
  sha,
  write,
  type PreviewWorld,
} from '../support/criterion-preview.js';
import type { Selection } from '../support/artifact-derivatives.js';
import { open, post as saveEdit, readRevision, saveOk } from '../support/artifact-edits.js';
import {
  compareSnapshot,
  draftOk,
  getWb,
  putWb,
  putWbOk,
  readSnapshot,
  receipt,
  restore,
  snapshotOk,
  tab,
  wbPath,
} from '../support/artifact-workbench.js';

/**
 * Cowork 22d (ADR-0233 addendum): pinned workbench tabs, recoverable drafts, snapshots and restore
 * through the 22c save path. Real PostgreSQL under app_runtime, the native API and real Keycloak
 * principals; every tab, snapshot and restore goes through a criterion selection.
 */
let w: PreviewWorld;
let t: Awaited<ReturnType<typeof reviewed>>;
let project: string;
beforeAll(async () => {
  w = await previewWorld('artifact-workbench');
  t = await reviewed(w, 'Work on the plan');
  project = w.p.analyticsProject;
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
/** Change a stored artifact as an operator would (artifacts are immutable to everyone else). */
async function operator(sql: string, params: unknown[]) {
  await w.db.su.query('ALTER TABLE artifacts DISABLE TRIGGER artifacts_immutable');
  try {
    await w.db.su.query(sql, params);
  } finally {
    await w.db.su.query('ALTER TABLE artifacts ENABLE TRIGGER artifacts_immutable');
  }
}
async function file(seq: number, path: string, body: string) {
  const v = await write(w, t.run.id, seq, path, body);
  return { ...v, ev: await evidence(w, 'run', t.run.id, `artifact:${v.id}`, v.digest) };
}
/** Reset dave's layout to empty (discarding every draft) so each test starts clean. */
async function reset() {
  const wb = await getWb(w, w.dave, project);
  if (wb.revision === 0) return 0;
  const cleared = await putWbOk(w, w.dave, project, wb.revision, {
    tabs: [],
    discardDrafts: wb.tabs.map((x) => x.tabId),
  });
  return cleared.revision;
}

describe('pinned tabs and split view', () => {
  it('keeps two same-name tabs at distinct revisions, split, through reload', async () => {
    const first = await file(10, 'docs/plan.md', '# Plan\nstep 1\n');
    const second = await file(11, 'docs/plan.md', '# Plan\nstep 1\nstep 2\n');
    const empty = await getWb(w, w.dave, project);
    expect(empty).toMatchObject({ revision: 0, split: 'single', tabs: [] });

    const a = tab({ taskId: t.task.id, selection: live(first.ev) });
    const b = tab({ taskId: t.task.id, selection: live(second.ev), pane: 'secondary' });
    const wb = await putWbOk(w, w.dave, project, 0, { split: 'split', tabs: [a, b] });
    expect(wb).toMatchObject({
      revision: 1,
      split: 'split',
      active: { primary: a.tabId, secondary: b.tabId },
    });
    expect(wb.tabs.map((x) => [x.tabId, x.pane, x.pinned, x.state])).toEqual([
      [a.tabId, 'primary', true, 'editable'],
      [b.tabId, 'secondary', true, 'editable'],
    ]);
    // Same name, distinct source revisions, distinct tabs.
    expect(wb.tabs[0]!.name).toBe(wb.tabs[1]!.name);
    expect(wb.tabs[0]!.source!.sha256).toBe(first.digest);
    expect(wb.tabs[1]!.source!.sha256).toBe(second.digest);

    // Edit each independently: a successor in one tab, a draft in the other.
    const saved = await saveOk(
      w,
      w.dave,
      t.task.id,
      live(first.ev),
      { content: '# Plan\nstep 1 (done)\n', sourceSha256: first.digest },
      0,
    );
    const draft = await draftOk(w, w.dave, project, b.tabId, 0, '# Plan\nstep 2 first\n');
    expect(draft).toMatchObject({
      baseRevision: 0,
      baseSha256: second.digest,
      headRevision: 0,
      sha256: text('# Plan\nstep 2 first\n'),
      revision: 1,
    });
    // Show revision 1 in tab A.
    const moved = await putWbOk(w, w.dave, project, wb.revision, {
      split: 'split',
      tabs: [{ ...a, selectedRevision: 1 }, b],
    });
    expect(moved.revision).toBe(2);

    // Reload: same layout, same order, the draft kept, the other tab's head moved on.
    const again = await getWb(w, w.dave, project);
    expect(again.revision).toBe(2);
    expect(again.tabs[0]).toMatchObject({
      tabId: a.tabId,
      selectedRevision: 1,
      head: { revision: 1, sha256: saved.revision.sha256 },
      draft: null,
    });
    expect(again.tabs[1]).toMatchObject({
      tabId: b.tabId,
      head: { revision: 0 },
      draft: { text: '# Plan\nstep 2 first\n' },
    });
    expect((await readRevision(w, w.dave, t.task.id, live(second.ev), 0)).text).toBe(
      '# Plan\nstep 1\nstep 2\n',
    );
    // Another person's workbench in the same project is their own, and empty.
    expect((await getWb(w, w.alice, project)).tabs).toEqual([]);
    await reset();
  });

  it('refuses a stale layout revision and returns the current layout', async () => {
    const f = await file(12, 'stale.md', 's\n');
    const rev = await reset();
    const one = await putWbOk(w, w.dave, project, rev, {
      tabs: [tab({ taskId: t.task.id, selection: live(f.ev) })],
    });
    const res = await putWb(w, w.dave, project, rev, { tabs: [] }).expect(412);
    expect(res.body).toMatchObject({
      code: 'artifact_workbench_layout_changed',
      workbench: { revision: one.revision },
    });
    expect(res.headers.etag).toBe(`"${one.revision}"`);
    expect((await getWb(w, w.dave, project)).tabs).toHaveLength(1);
    const noMatch = await w.dave.put(
      wbPath(project),
      { split: 'single', active: { primary: null, secondary: null }, tabs: [] },
      w.h,
    );
    expect(noMatch.status).toBe(428);
    // A tab keeps its selection for life.
    const t0 = one.tabs[0]!;
    const changed = await putWb(w, w.dave, project, one.revision, {
      tabs: [
        tab({
          tabId: t0.tabId,
          taskId: t.task.id,
          selection: { ...live(f.ev), position: 1, criterion: CRITERIA[1]! },
        }),
      ],
    });
    expect(changed.status).toBe(400);
    await reset();
  });
});

describe('dirty close: save, discard draft, cancel close', () => {
  it('needs an explicit decision to close a tab that holds a draft', async () => {
    const f = await file(20, 'close.md', 'c0\n');
    const rev = await reset();
    const x = tab({ taskId: t.task.id, selection: live(f.ev) });
    const wb = await putWbOk(w, w.dave, project, rev, { tabs: [x] });
    await draftOk(w, w.dave, project, x.tabId, 0, 'c1\n');

    // Closing without a decision changes nothing and names the dirty tab.
    const pending = await putWb(w, w.dave, project, wb.revision, { tabs: [] }).expect(409);
    expect(pending.body.code).toBe('artifact_workbench_draft_pending');
    expect(pending.body.errors).toEqual([{ path: `tabs.${x.tabId}`, message: 'Unsaved draft' }]);

    // Cancel close: nothing to send; the tab and its draft are as they were.
    let now = await getWb(w, w.dave, project);
    expect(now.revision).toBe(wb.revision);
    expect(now.tabs[0]!.draft!.text).toBe('c1\n');

    // Save: the draft becomes a successor (22c), the draft is discarded, then the tab closes.
    const draft = now.tabs[0]!.draft!;
    await saveOk(
      w,
      w.dave,
      t.task.id,
      live(f.ev),
      { content: draft.text, sourceSha256: f.digest },
      draft.baseRevision,
    );
    await w.dave.delete(wbPath(project, `/tabs/${x.tabId}/draft`), w.h).expect(204);
    const closed = await putWbOk(w, w.dave, project, now.revision, { tabs: [] });
    expect(closed.tabs).toEqual([]);
    expect((await open(w, w.dave, t.task.id, live(f.ev))).head).toMatchObject({
      revision: 1,
      sha256: text('c1\n'),
    });

    // Discard draft: closing with the tab named in discardDrafts drops the draft with the tab.
    const y = tab({ taskId: t.task.id, selection: live(f.ev), selectedRevision: 1 });
    const reopened = await putWbOk(w, w.dave, project, closed.revision, { tabs: [y] });
    await draftOk(w, w.dave, project, y.tabId, 1, 'c2 never saved\n');
    now = await putWbOk(w, w.dave, project, reopened.revision, {
      tabs: [],
      discardDrafts: [y.tabId],
    });
    expect(now.tabs).toEqual([]);
    const left = await w.db.su.query(
      `SELECT count(*)::int AS n FROM artifact_workbench_drafts WHERE tab_id = $1`,
      [y.tabId],
    );
    expect(left.rows[0].n).toBe(0);
    // Nothing was saved from the discarded draft.
    expect((await open(w, w.dave, t.task.id, live(f.ev))).head!.revision).toBe(1);
  });

  it('checks a draft base exists and bounds the draft', async () => {
    const f = await file(21, 'bounds.txt', 'b\n');
    const rev = await reset();
    const x = tab({ taskId: t.task.id, selection: live(f.ev) });
    await putWbOk(w, w.dave, project, rev, { tabs: [x] });
    const path = wbPath(project, `/tabs/${x.tabId}/draft`);
    expect((await w.dave.put(path, { baseRevision: 3, content: 'x' }, w.h)).status).toBe(400);
    expect(
      (await w.dave.put(path, { baseRevision: 0, content: 'a'.repeat(262_145) }, w.h)).status,
    ).toBe(413);
    expect((await w.dave.put(path, { baseRevision: 0, content: 'a\u0000' }, w.h)).status).toBe(400);
    expect((await w.dave.put(path, { baseRevision: 0, content: 'x', extra: 1 }, w.h)).status).toBe(
      400,
    );
    const again = await draftOk(w, w.dave, project, x.tabId, 0, 'one');
    const later = await draftOk(w, w.dave, project, x.tabId, 0, 'two');
    expect(later.revision).toBe(again.revision + 1);
    await reset();
  });

  it('expires a draft after 30 days unused and purges it', async () => {
    const f = await file(22, 'old.txt', 'o\n');
    const rev = await reset();
    const x = tab({ taskId: t.task.id, selection: live(f.ev) });
    await putWbOk(w, w.dave, project, rev, { tabs: [x] });
    await draftOk(w, w.dave, project, x.tabId, 0, 'old draft');
    await w.db.su.query(
      `UPDATE artifact_workbench_drafts SET updated_at = now() - interval '31 days' WHERE tab_id = $1`,
      [x.tabId],
    );
    expect((await getWb(w, w.dave, project)).tabs[0]!.draft).toBeNull();
    const purged = await w.db.su.query<{ n: number }>(`SELECT artifact_workbench_purge($1) AS n`, [
      w.tenant,
    ]);
    expect(purged.rows[0]!.n).toBeGreaterThanOrEqual(1);
    const left = await w.db.su.query(
      `SELECT count(*)::int AS n FROM artifact_workbench_drafts WHERE tab_id = $1`,
      [x.tabId],
    );
    expect(left.rows[0].n).toBe(0);
    await reset();
  });
});

describe('snapshots and restore', () => {
  it('snapshots a successor, compares it with a newer head and restores it as a successor', async () => {
    const f = await file(30, 'totals.md', 'North: 10\n');
    const rev = await reset();
    const x = tab({ taskId: t.task.id, selection: live(f.ev) });
    await putWbOk(w, w.dave, project, rev, { tabs: [x] });
    const q = live(f.ev);
    await saveOk(w, w.dave, t.task.id, q, { content: 'North: 11\n', sourceSha256: f.digest }, 0);
    const snap = await snapshotOk(w, w.dave, project, x.tabId, 1, 'Before the late change');
    expect(snap).toMatchObject({
      name: 'Before the late change',
      revision: 1,
      sha256: text('North: 11\n'),
      state: 'editable',
    });
    const source = await snapshotOk(w, w.dave, project, x.tabId, 0, 'Reviewed source');
    expect(source).toMatchObject({ revision: 0, documentId: null, sha256: f.digest });
    // No bytes were copied: a snapshot is a reference.
    expect((await readSnapshot(w, w.dave, project, snap.snapshotId)).text).toBe('North: 11\n');
    await saveOk(w, w.dave, t.task.id, q, { content: 'North: 99\n', sourceSha256: f.digest }, 1);

    const c = await compareSnapshot(w, w.dave, project, snap.snapshotId);
    expect(c).toMatchObject({
      identical: false,
      historical: { revision: 1 },
      head: { revision: 2 },
    });
    expect(c.diff!.hunks.flatMap((h) => h.lines).filter((l) => l.op !== 'context')).toEqual([
      expect.objectContaining({ op: 'remove', text: 'North: 11' }),
      expect.objectContaining({ op: 'add', text: 'North: 99' }),
    ]);

    const key = `restore-${randomUUID()}`;
    const res = await restore(
      w,
      w.dave,
      project,
      snap.snapshotId,
      c.head.revision,
      snap.sha256,
      key,
    );
    expect(res.status).toBe(201);
    const r = receipt(res.body);
    expect(r).toMatchObject({
      state: 'restored',
      snapshotId: snap.snapshotId,
      historical: { revision: 1, sha256: text('North: 11\n') },
      checkedHead: { revision: 2, sha256: text('North: 99\n') },
      successor: { revision: 3, parentRevision: 2, sha256: text('North: 11\n') },
      replayed: false,
    });
    expect((await readRevision(w, w.dave, t.task.id, q, 3)).text).toBe('North: 11\n');
    // A lost reply replays the receipt; the same key for another request is refused.
    const replay = await restore(w, w.dave, project, snap.snapshotId, 2, snap.sha256, key);
    expect(replay.status).toBe(201);
    expect(receipt(replay.body)).toMatchObject({ replayed: true, receiptId: r.receiptId });
    const reuse = await restore(w, w.dave, project, source.snapshotId, 3, source.sha256, key);
    expect(reuse.status).toBe(422);
    expect(reuse.body.code).toBe('idempotency_key_reuse');
    // Restoring bytes the head already holds reports so and saves nothing.
    const same = await restore(w, w.dave, project, snap.snapshotId, 3, snap.sha256);
    expect(same.status).toBe(200);
    expect(receipt(same.body)).toMatchObject({ state: 'unchanged', successor: null });
    expect((await open(w, w.dave, t.task.id, q)).head!.revision).toBe(3);
    // The restore receipt binds historical revision, checked head and successor.
    const stored = await w.db.su.query(
      `SELECT historical_revision, checked_head, successor_revision, outcome
         FROM artifact_workbench_restores WHERE snapshot_id = $1 ORDER BY created_at`,
      [snap.snapshotId],
    );
    expect(stored.rows).toEqual([
      { historical_revision: 1, checked_head: 2, successor_revision: 3, outcome: 'restored' },
      { historical_revision: 1, checked_head: 3, successor_revision: null, outcome: 'unchanged' },
    ]);
    // Snapshots are listed newest first.
    const list = await w.dave.get(wbPath(project, '/snapshots'), w.h).expect(200);
    expect(list.body.items.slice(0, 2).map((s: { name: string }) => s.name)).toEqual([
      'Reviewed source',
      'Before the late change',
    ]);
    await reset();
  });

  it('requires a fresh comparison after an intervening change and keeps nothing', async () => {
    const f = await file(31, 'race.md', 'r0\n');
    const rev = await reset();
    const x = tab({ taskId: t.task.id, selection: live(f.ev) });
    await putWbOk(w, w.dave, project, rev, { tabs: [x] });
    const q = live(f.ev);
    const snap = await snapshotOk(w, w.dave, project, x.tabId, 0, 'Original');
    await saveOk(w, w.dave, t.task.id, q, { content: 'r1\n', sourceSha256: f.digest }, 0);
    const c = await compareSnapshot(w, w.dave, project, snap.snapshotId);
    expect(c.head.revision).toBe(1);
    // Someone saves after the comparison.
    await saveOk(w, w.alice, t.task.id, q, { content: 'r2\n', sourceSha256: f.digest }, 1);
    const stale = await restore(w, w.dave, project, snap.snapshotId, c.head.revision, snap.sha256);
    expect(stale.status).toBe(412);
    expect(stale.body).toMatchObject({ code: 'artifact_edit_head_changed', head: { revision: 2 } });
    expect(stale.body.draftSha256).toBe(f.digest);
    const n = await w.db.su.query(
      `SELECT count(*)::int AS n FROM artifact_workbench_restores WHERE snapshot_id = $1`,
      [snap.snapshotId],
    );
    expect(n.rows[0].n).toBe(0);
    // Compared again, the restore goes through on top of the new head.
    const again = await compareSnapshot(w, w.dave, project, snap.snapshotId);
    const ok = await restore(w, w.dave, project, snap.snapshotId, again.head.revision, snap.sha256);
    expect(ok.status).toBe(201);
    expect(receipt(ok.body).successor).toMatchObject({ revision: 3, sha256: f.digest });
    await reset();
  });

  it('lets exactly one of a racing save and restore win', async () => {
    const f = await file(32, 'duel.md', 'd0\n');
    const rev = await reset();
    const x = tab({ taskId: t.task.id, selection: live(f.ev) });
    await putWbOk(w, w.dave, project, rev, { tabs: [x] });
    const q = live(f.ev);
    await saveOk(w, w.dave, t.task.id, q, { content: 'd1\n', sourceSha256: f.digest }, 0);
    const snap = await snapshotOk(w, w.dave, project, x.tabId, 0, 'Source');
    const [s, r] = await Promise.all([
      saveEdit(w, w.alice, t.task.id, q, { content: 'd2\n', sourceSha256: f.digest }, 1),
      restore(w, w.dave, project, snap.snapshotId, 1, snap.sha256),
    ]);
    expect([s.status, r.status].sort()).toEqual([201, 412]);
    const head = (await open(w, w.dave, t.task.id, q)).head!;
    expect(head.revision).toBe(2);
    expect(head.sha256).toBe(s.status === 201 ? text('d2\n') : f.digest);
    await reset();
  });

  it('keeps the original evidence and acceptance receipt when restoring recorded evidence', async () => {
    const r = await reviewed(w, 'Accepted, then restored');
    const v = await write(w, r.run.id, 40, 'final.md', '# Final\n');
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
    const rev = await reset();
    const x = tab({ taskId: r.task.id, selection: recorded });
    const wb = await putWbOk(w, w.dave, project, rev, { tabs: [x] });
    expect(wb.tabs[0]).toMatchObject({ state: 'editable', selection: { transitionId } });
    const snap = await snapshotOk(w, w.dave, project, x.tabId, 0, 'As accepted');
    await saveOk(
      w,
      w.dave,
      r.task.id,
      recorded,
      { content: '# Final, edited\n', sourceSha256: v.digest },
      0,
    );
    const res = await restore(w, w.dave, project, snap.snapshotId, 1, v.digest);
    expect(res.status).toBe(201);
    expect(receipt(res.body).successor).toMatchObject({ revision: 2, sha256: v.digest });
    // The reviewed bytes, the criterion's recorded evidence and the receipt are unchanged.
    const p = await preview(w, w.dave, r.task.id, recorded);
    expect(p.preview.observedSha256).toBe(v.digest);
    expect(p.recordedEvidenceIds).toEqual([ev]);
    const row = await w.db.su.query(
      `SELECT content_sha256 FROM task_transition_evidence WHERE transition_id=$1 AND evidence_id=$2`,
      [transitionId, ev],
    );
    expect(row.rows[0].content_sha256).toBe(v.digest);
    const d = TaskDetail.parse((await w.alice.get(`/v1/tasks/${r.task.id}`, w.h).expect(200)).body);
    expect(d.task.state).toBe('accepted');
    expect(d.acceptance!.transitionId).toBe(transitionId);
    await reset();
  });
});

describe('revocation and source deletion', () => {
  it('withholds a draft when source access is revoked, and refuses its use', async () => {
    const f = await file(50, 'revoked.csv', 'id\n1\n');
    const rev = await reset();
    const x = tab({ taskId: t.task.id, selection: live(f.ev) });
    await putWbOk(w, w.dave, project, rev, { tabs: [x] });
    await draftOk(w, w.dave, project, x.tabId, 0, 'id\n1\n2\n');
    const snap = await snapshotOk(w, w.dave, project, x.tabId, 0, 'Export');
    // The source becomes a restricted export the member may not read.
    await operator(`UPDATE artifacts SET kind = 'data_export' WHERE id = $1`, [f.id]);
    try {
      const wb = await getWb(w, w.dave, project);
      expect(wb.tabs[0]).toMatchObject({
        tabId: x.tabId,
        state: 'inaccessible',
        source: null,
        head: null,
        draft: null,
      });
      expect(JSON.stringify(wb)).not.toContain('1\\n2');
      const write = await w.dave.put(
        wbPath(project, `/tabs/${x.tabId}/draft`),
        { baseRevision: 0, content: 'x' },
        w.h,
      );
      expect(write.status).toBe(403);
      await w.dave.get(wbPath(project, `/snapshots/${snap.snapshotId}`), w.h).expect(404);
      const r = await restore(w, w.dave, project, snap.snapshotId, 0, snap.sha256);
      expect(r.status).toBe(403);
    } finally {
      await operator(`UPDATE artifacts SET kind = 'file_content' WHERE id = $1`, [f.id]);
    }
    // Readable again, the draft is still there.
    expect((await getWb(w, w.dave, project)).tabs[0]!.draft!.text).toBe('id\n1\n2\n');
    await reset();
  });

  it('removes tabs, drafts and snapshots with a purged source; an old snapshot URL is gone', async () => {
    const f = await file(51, 'purged.md', 'p\n');
    const rev = await reset();
    const x = tab({ taskId: t.task.id, selection: live(f.ev) });
    await putWbOk(w, w.dave, project, rev, { tabs: [x] });
    await saveOk(w, w.dave, t.task.id, live(f.ev), { content: 'p1\n', sourceSha256: f.digest }, 0);
    await draftOk(w, w.dave, project, x.tabId, 1, 'p2\n');
    const snap = await snapshotOk(w, w.dave, project, x.tabId, 1, 'Successor');
    await restore(w, w.dave, project, snap.snapshotId, 1, snap.sha256).expect(200);
    await operator(`DELETE FROM artifacts WHERE id = $1`, [f.id]);
    const left = await w.db.su.query<Record<string, number>>(
      `SELECT (SELECT count(*)::int FROM artifact_workbench_tabs WHERE tab_id=$1) AS tabs,
              (SELECT count(*)::int FROM artifact_workbench_drafts WHERE tab_id=$1) AS drafts,
              (SELECT count(*)::int FROM artifact_workbench_snapshots WHERE id=$2) AS snaps,
              (SELECT count(*)::int FROM artifact_workbench_restores WHERE snapshot_id=$2) AS receipts`,
      [x.tabId, snap.snapshotId],
    );
    expect(left.rows[0]).toEqual({ tabs: 0, drafts: 0, snaps: 0, receipts: 0 });
    const gone = await w.dave.get(wbPath(project, `/snapshots/${snap.snapshotId}`), w.h);
    expect(gone.status).toBe(404);
    expect(
      (await w.dave.get(wbPath(project, `/snapshots/${snap.snapshotId}/compare`), w.h)).status,
    ).toBe(404);
    expect((await getWb(w, w.dave, project)).tabs).toEqual([]);
  });
});
