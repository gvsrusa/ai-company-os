import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ComparisonAttemptEvidence,
  ComparisonGroup,
  Task,
  publicationPin,
} from '@aicos/contracts';
import { comparisonWorld, type ComparisonWorld } from '../support/comparison-groups.js';

/**
 * Cowork 18 (ADR-0246): comparison groups with real PostgreSQL, Keycloak tokens and the Rust API.
 *
 * - Two attempts start under one pinned brief, each a child task with its own run, reservation
 *   and staging namespace; the joint cap is admitted against project/company headroom under the
 *   admission spend lock, so concurrent groups competing for the same headroom admit one.
 * - Selection needs an eligible selector who opened that attempt's evidence at its current
 *   output digest; concurrent opposite selections settle on one; the other attempt is cancelled.
 * - The fence refuses attempt runs' own publication; only the selected output can be a start
 *   source for the parent task, which publishes through the ordinary run path (also after a
 *   restart between selection and publication). Stop cancels and fences both attempts.
 */
let w: ComparisonWorld;

beforeAll(async () => {
  w = await comparisonWorld('cmp');
}, 180_000);
afterAll(async () => {
  await w?.close();
});

const created = async (task: string, over = {}) => {
  const res = await w.start(task, over);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return ComparisonGroup.parse(res.body);
};
const runOf = (g: ComparisonGroup, i: 0 | 1) => g.attempts[i]!.run.id;
const open = async (who = w.dave, g: ComparisonGroup, i: 0 | 1) =>
  ComparisonAttemptEvidence.parse((await w.evidence(who, g, g.attempts[i]!).expect(200)).body);
const fresh = (g: ComparisonGroup, who = w.alice) => w.group(who, g.id);
const taskOf = async (id: string) =>
  Task.parse((await w.alice.get(`/v1/tasks/${id}`, w.h).expect(200)).body.task);

describe('comparison groups', () => {
  let g: ComparisonGroup;

  it('previews the pinned brief, both caps and the headroom', async () => {
    const pv = await w.preview(w.alice, w.task);
    expect(pv.refusal).toBeNull();
    expect(pv.brief.taskId).toBe(w.task);
    expect(pv.groupCapMicros).toBe(700_000);
    expect(pv.attempts.map((a) => a.label)).toEqual(['A', 'B']);
    expect(pv.headroom.requiredMicros).toBe(700_000);
  });

  it('starts two isolated attempts with their own reservations; replays; refuses key reuse', async () => {
    const pv = await w.preview(w.alice, w.task);
    const body = {
      clientRequestId: `cmp-${randomUUID()}`,
      briefRevision: pv.brief.revision,
      briefDigest: pv.brief.digest,
      ...w.attemptsBody(),
    };
    const first = await w.create(w.alice, w.task, body);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    g = ComparisonGroup.parse(first.body);
    expect(g.status).toBe('running');
    expect(g.attempts.map((a) => a.stagingNamespace)).toEqual([
      `comparison/${g.id}/1`,
      `comparison/${g.id}/2`,
    ]);
    expect(new Set(g.attempts.map((a) => a.childTaskId)).size).toBe(2);
    expect(g.attempts[0]!.childTaskId).not.toBe(w.task);
    expect(g.attempts.map((a) => a.inputDigest)).toEqual([g.inputDigest, g.inputDigest]);
    const caps = await w.q<{ reserved_micros: string }>(
      `SELECT reserved_micros::text FROM comparison_attempts WHERE group_id = $1 ORDER BY ordinal`,
      [g.id],
    );
    expect(caps.map((c) => Number(c.reserved_micros))).toEqual([300_000, 400_000]);
    expect(g.capMicros).toBe(700_000);
    const replay = await w.create(w.alice, w.task, body);
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(g.id);
    const reused = await w.create(w.alice, w.task, { ...body, ...w.attemptsBody({ capA: 1000 }) });
    expect(reused.status).toBe(409);
    expect(reused.body.code).toBe('comparison_key_reused');
    expect((await w.q(`SELECT 1 FROM comparison_groups WHERE task_id = $1`, [w.task])).length).toBe(
      1,
    );
  });

  it('refuses a second running group on the task and further starts of an attempt', async () => {
    const second = await w.start(w.task);
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('comparison_group_running');
    const child = g.attempts[0]!.childTaskId;
    const again = await w.alice.post(
      `/v1/tasks/${child}/runs`,
      { agentId: w.ids.ada },
      { ...w.h, 'Idempotency-Key': randomUUID() },
    );
    expect(again.status).toBe(409);
    // A running attempt passes the run effect fence (its other effects are not comparison's).
    expect(
      await w.asRuntime(`SELECT public.run_effect_fence($1::uuid, $2::uuid)`, [
        w.tenant,
        runOf(g, 0),
      ]),
    ).toBeNull();
  });

  it('refuses selection before the evidence is opened, and of an unfinished attempt', async () => {
    const before = await w.select(w.dave, g, g.attempts[0]!);
    expect(before.status).toBe(409);
    expect(['comparison_output_ineligible', 'comparison_evidence_unopened']).toContain(
      before.body.code,
    );
  });

  it('records evidence opens and shows the differences', async () => {
    // Spend is recorded while the attempts run; duplicate charges are one reservation each.
    await w.spend(runOf(g, 0), 'settled', 120_000);
    await w.spend(runOf(g, 1), 'settled', 90_000);
    await w.spend(runOf(g, 1), 'ambiguous', 10_000);
    await w.finish(runOf(g, 0), [
      ['src/total.mjs', 'export const total = (c) => Math.round(c);\n'],
      ['README.md', 'same\n'],
    ]);
    await w.finish(runOf(g, 1), [
      ['src/total.mjs', 'export const total = (c) => Math.round(c * 100) / 100;\n'],
      ['README.md', 'same\n'],
      ['test/total.test.mjs', 'test\n'],
    ]);
    g = await fresh(g, w.dave);
    expect(g.attempts.every((a) => a.output.eligible)).toBe(true);
    expect(g.attempts.every((a) => !a.openedByViewer)).toBe(true);
    expect(g.viewer.canSelect).toBe(true);
    expect(g.differences.map((d) => [d.path, d.status])).toEqual([
      ['src/total.mjs', 'different'],
      ['test/total.test.mjs', 'only_b'],
      ['README.md', 'same'],
    ]);
    expect(g.attempts[1]!.spend.settledMicros).toBe(90_000);
    expect(g.attempts[1]!.spend.ambiguousMicros).toBe(10_000);
    const unopened = await w.select(w.dave, g, g.attempts[1]!);
    expect(unopened.status).toBe(409);
    expect(unopened.body.code).toBe('comparison_evidence_unopened');
    const ev = await open(w.dave, g, 1);
    expect(ev.files.map((f) => f.path).sort()).toEqual([
      'README.md',
      'src/total.mjs',
      'test/total.test.mjs',
    ]);
    expect(ev.attempt.openedByViewer).toBe(true);
    await open(w.dave, g, 0);
    g = await fresh(g, w.dave);
    expect(g.attempts.every((a) => a.openedByViewer)).toBe(true);
    // alice opened nothing: her view is her own.
    expect((await fresh(g)).attempts.some((a) => a.openedByViewer)).toBe(false);
  });

  it('refuses a stale digest or group revision', async () => {
    const stale = await w.select(w.dave, g, g.attempts[1]!, {
      outputDigest: `sha256:${'1'.repeat(64)}`,
    });
    expect(stale.status).toBe(412);
    const old = await w.select(w.dave, g, g.attempts[1]!, { revision: g.revision + 1 });
    expect(old.status).toBe(412);
  });

  it('refuses an attempt run as a start source before selection (API and DB)', async () => {
    const pin = {
      runId: g.attempts[1]!.run.id,
      terminalSeq: g.attempts[1]!.output.terminal!.seq,
      manifestDigest: g.attempts[1]!.output.manifestDigest!,
    };
    const early = await w.publish(w.alice, w.task, pin);
    expect([404, 409, 422]).toContain(early.status);
    // Attempt A's files cannot seed attempt B's child task, nor any other task.
    const cross = await w.publish(w.alice, w.other, pin);
    expect([404, 409, 422]).toContain(cross.status);
  });

  it('fences an attempt run from publishing its own work', async () => {
    const refused = await w.asRuntime(
      `SELECT public.comparison_publication_fence($1::uuid, $2::uuid)`,
      [w.tenant, runOf(g, 0)],
    );
    expect(refused).toMatch(/comparison_attempt_unpublished/);
  });

  it('settles concurrent opposite selections on one result and cancels the other attempt', async () => {
    // Both eligible selectors opened the attempt they pick: the race is real.
    await open(w.alice, g, 1);
    const [a, b] = await Promise.all([
      w.select(w.dave, g, g.attempts[0]!),
      w.select(w.alice, g, g.attempts[1]!),
    ]);
    expect([a.status, b.status].filter((s) => s === 201)).toHaveLength(1);
    const loser = a.status === 201 ? b : a;
    expect([409, 412]).toContain(loser.status);
    const winner = a.status === 201 ? 'A' : 'B';
    g = await fresh(g, w.dave);
    expect(g.status).toBe('selected');
    expect(g.selection?.label).toBe(winner);
    const won = winner === 'A' ? 0 : 1;
    const lost = (1 - won) as 0 | 1;
    const again = await w.select(w.dave, g, g.attempts[lost]!);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('comparison_already_selected');
    // Loser spend stays visible; each charge is counted once.
    expect(g.attempts.map((x) => x.spend.settledMicros)).toEqual([120_000, 90_000]);
    expect(g.attempts[1]!.spend.ambiguousMicros).toBe(10_000);
    expect(
      (
        await w.q<{ n: number }>(
          `SELECT count(*)::int AS n FROM comparison_selections WHERE group_id = $1`,
          [g.id],
        )
      )[0]!.n,
    ).toBe(1);
    expect(
      await w.asRuntime(`SELECT public.comparison_fence($1::uuid, $2::uuid)`, [
        w.tenant,
        runOf(g, lost),
      ]),
    ).toMatch(/not_selected/);
    expect(
      await w.asRuntime(`SELECT public.comparison_fence($1::uuid, $2::uuid)`, [
        w.tenant,
        runOf(g, won),
      ]),
    ).toBeNull();
  });

  it('refuses the unselected output and publishes the selected one after a restart', async () => {
    const lost = g.selection!.label === 'A' ? 1 : 0;
    const loser = await w.publish(w.alice, w.task, {
      runId: g.attempts[lost]!.run.id,
      terminalSeq: g.attempts[lost]!.output.terminal!.seq,
      manifestDigest: g.attempts[lost]!.output.manifestDigest!,
    });
    expect(loser.status).toBe(409);
    expect(loser.body.code).toBe('comparison_not_selected');
    await w.api.restart();
    const pub = await w.publish(w.alice, w.task, publicationPin(g.selection!));
    expect(pub.status, JSON.stringify(pub.body)).toBe(202);
    const run = AgentRun.parse(pub.body);
    g = await fresh(g);
    expect(g.publications).toHaveLength(1);
    expect(g.publications[0]!.runId).toBe(run.id);
    expect(g.publications[0]!.outputDigest).toBe(g.selection!.outputDigest);
    const [copy] = await w.q<{ source_run_id: string }>(
      `SELECT source_run_id::text FROM run_file_starts WHERE run_id = $1`,
      [run.id],
    );
    expect(copy!.source_run_id).toBe(g.selection!.runId);
    // The database refuses one attempt's files as the start of the other attempt's run.
    const other = g.attempts.find((x) => x.run.id !== g.selection!.runId)!;
    await expect(
      w.q(
        `INSERT INTO run_file_starts (tenant_id, company_id, task_id, run_id, source_run_id, source_terminal_seq,
           source_terminal_type, repository_id, base_sha, manifest_digest, file_count, total_bytes, created_by)
         SELECT tenant_id, company_id, $2, $3, source_run_id, source_terminal_seq, source_terminal_type,
                repository_id, base_sha, manifest_digest, file_count, total_bytes, created_by
           FROM run_file_starts WHERE run_id = $1`,
        [run.id, other.childTaskId, other.run.id],
      ),
    ).rejects.toThrow(/comparison_attempt_isolated/);
    // The ordinary publication path is not fenced for the parent task's run.
    expect(
      await w.asRuntime(`SELECT public.comparison_publication_fence($1::uuid, $2::uuid)`, [
        w.tenant,
        run.id,
      ]),
    ).toBeNull();
  });
});

describe('stop and headroom', () => {
  it('stops a running group: cancels both attempts and fences them', async () => {
    const t = await w.readyTask('Stop me');
    const g = await created(t);
    expect(g.viewer.canStop).toBe(true);
    const bad = await w.stop(w.alice, g, { revision: g.revision + 5 });
    expect(bad.status).toBe(412);
    const res = await w.stop(w.alice, g, { reason: 'Brief was wrong' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const s = ComparisonGroup.parse(res.body);
    expect(s.status).toBe('stopped');
    expect(s.stopReason).toBe('Brief was wrong');
    const cancels = await w.q<{ n: number }>(
      `SELECT count(*)::int AS n FROM agent_runs WHERE id = ANY($1::uuid[]) AND cancel_requested_at IS NOT NULL`,
      [s.attempts.map((a) => a.run.id)],
    );
    expect(cancels[0]!.n).toBe(2);
    expect(
      await w.asRuntime(`SELECT public.comparison_fence($1::uuid, $2::uuid)`, [
        w.tenant,
        runOf(s, 0),
      ]),
    ).toMatch(/stopped|comparison/);
    const sel = await w.select(w.alice, s, s.attempts[0]!);
    expect(sel.status).toBe(409);
    expect(sel.body.code).toBe('comparison_group_stopped');
    const twice = await w.stop(w.alice, s);
    expect(twice.status).toBe(409);
    // A stopped group no longer blocks a new one on the task, nor an ordinary run.
    const run = await w.alice.post(
      `/v1/tasks/${t}/runs`,
      { agentId: w.ids.ada },
      { ...w.h, 'Idempotency-Key': randomUUID() },
    );
    expect(run.status, JSON.stringify(run.body)).toBe(202);
  });

  it('refuses a stale brief', async () => {
    const t = await w.readyTask('Stale brief');
    const pv = await w.preview(w.alice, t);
    const task = await taskOf(t);
    await w.alice
      .patch(
        `/v1/tasks/${t}`,
        { description: 'Changed.' },
        { ...w.h, 'If-Match': `"${task.version}"` },
      )
      .expect(200);
    const res = await w.create(w.alice, t, {
      clientRequestId: `cmp-${randomUUID()}`,
      briefRevision: pv.brief.revision,
      briefDigest: pv.brief.digest,
      ...w.attemptsBody(),
    });
    expect(res.status).toBe(412);
  });

  it('admits one of two groups competing for the same headroom; refuses insufficient', async () => {
    const project = (await w.alice.get(`/v1/projects/${w.p.commerceProject}/spend-limit`, w.h))
      .body as {
      version?: number;
    };
    const set = await w.alice.put(
      `/v1/projects/${w.p.commerceProject}/spend-limit`,
      { limitMicros: 2_000_000 },
      { ...w.h, 'If-Match': `"${project.version ?? 0}"` },
    );
    expect([200, 201], JSON.stringify(set.body)).toContain(set.status);
    const pv = await w.preview(
      w.alice,
      w.other,
      w.attemptsBody({ capA: 1_900_000, capB: 1_900_000 }),
    );
    expect(pv.headroom.sufficient).toBe(false);
    const tooMuch = await w.start(w.other, { capA: 1_900_000, capB: 1_900_000 });
    // Caps above the policy per-run cap are lowered to it (2 000 000): still more than the headroom.
    expect(tooMuch.status).toBe(409);
    expect(tooMuch.body.code).toBe('comparison_headroom_insufficient');
    const left = (await w.preview(w.alice, w.other)).headroom.remainingMicros ?? 0;
    // Each group fits alone; both together exceed what is left.
    const big = Math.min(1_900_000, Math.floor(left * 0.6));
    expect(big * 2).toBeGreaterThan(left);
    const [t3, t4] = [await w.readyTask('Race 1'), await w.readyTask('Race 2')];
    const [a, b] = await Promise.all([
      w.start(t3, { capA: Math.floor(big / 2), capB: Math.ceil(big / 2) }),
      w.start(t4, { capA: Math.floor(big / 2), capB: Math.ceil(big / 2) }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect([a.body.code, b.body.code]).toContain('comparison_headroom_insufficient');
  });
});
