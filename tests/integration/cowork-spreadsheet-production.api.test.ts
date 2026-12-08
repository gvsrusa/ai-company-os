import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { ArtifactProduction, ArtifactProductionList, TaskEvidence } from '@aicos/contracts';
import { previewWorld, reviewed, sha, type PreviewWorld } from '../support/criterion-preview.js';
import {
  base,
  confirm,
  download,
  independentTotals,
  inputEvidence,
  lostJob,
  ORDERS,
  previewOf,
  produce,
  request,
} from '../support/artifact-production.js';

/**
 * Cowork 23a (ADR-0238): produce an editable workbook from the known order dataset and validate
 * its formulas and totals independently. Real PostgreSQL under app_runtime, the native API and
 * real Keycloak principals. The input is stored as a worker stores a run artifact.
 */
let w: PreviewWorld;
let t: Awaited<ReturnType<typeof reviewed>>;
let input: Awaited<ReturnType<typeof inputEvidence>>;
let body: ReturnType<typeof request>;
type Job = z.infer<typeof ArtifactProduction>;
let job: Job;
beforeAll(async () => {
  w = await previewWorld('spreadsheet-production');
  t = await reviewed(w, 'Regional order totals');
  input = await inputEvidence(w, t.run.id, Buffer.from(ORDERS));
  body = request(w, t.version, input.evidenceId);
}, 120_000);
afterAll(async () => {
  await w?.api.close();
  await w?.db.drop();
});

const ok = (j: Job) => j.validation?.checks.every((c) => c.outcome === 'passed');

describe('produce and validate a workbook', () => {
  it('previews every reviewed value before anything runs', async () => {
    const p = await previewOf(w, w.alice, t.task.id, body);
    expect(p).toMatchObject({
      taskId: t.task.id,
      taskVersion: t.version,
      format: 'xlsx',
      location: 'platform_network_denied',
      employee: { id: w.agent.id, name: 'Builder' },
      skill: null,
      csv: { loss: expect.arrayContaining(['formulas_as_values', 'chart_dropped']) },
    });
    expect(p.inputs).toHaveLength(1);
    expect(p.inputs[0]!.source).toMatchObject({
      kind: 'artifact',
      sha256: sha(Buffer.from(ORDERS)),
    });
    expect(p.inputs[0]!.rows).toBe(7);
    expect(p.checks.map((c) => c.id)).toContain('requested_totals');
    // The same request previews to the same digest; nothing was queued.
    expect((await previewOf(w, w.alice, t.task.id, body)).previewSha256).toBe(p.previewSha256);
    const list = ArtifactProductionList.parse(
      (await w.alice.get(base(t.task.id), w.h).expect(200)).body,
    );
    expect(list.items).toHaveLength(0);
  });

  it('produces a workbook whose validated totals reconcile with an independent calculation', async () => {
    ({ job } = await produce(w, w.alice, t.task.id, body));
    expect(job.state).toBe('validated');
    expect(job.attempt).toBe(1);
    expect(job.attempts[0]).toMatchObject({
      attempt: 1,
      inputsRehashed: true,
      outcome: 'completed',
    });
    expect(job.summary).toEqual({
      rowsIn: 7,
      duplicatesRemoved: 1,
      rowsOut: 6,
      groups: 4,
      total: '1416.20',
    });
    expect(ok(job)).toBe(true);
    expect(job.validation!.checks).toHaveLength(13);
    const indep = independentTotals(ORDERS);
    expect(indep.total).toBe('1416.20');
    expect(job.validation!.expected).toEqual({
      rows: indep.rows,
      duplicatesRemoved: indep.duplicates,
      groups: indep.groups,
      total: indep.total,
    });
    expect(job.independentlyAccepted).toBe(false);
  });

  it('delivers digest-checked bytes as an attachment and never through the raw artifact URL', async () => {
    const wb = job.outputs.find((o) => o.role === 'workbook')!;
    const csv = job.outputs.find((o) => o.role === 'csv')!;
    expect(csv.conversionLoss).toContain('formula_like_text_escaped');
    const res = await download(w, w.dave, t.task.id, job.id, 'workbook').expect(200);
    expect(res.headers['content-type']).toContain('spreadsheetml.sheet');
    expect(res.headers['content-disposition']).toMatch(/^attachment/);
    expect(res.headers['cache-control']).toBe('no-store');
    const bytes = res.body as Buffer;
    expect(sha(bytes)).toBe(wb.sha256);
    expect(bytes.subarray(0, 4).toString('latin1')).toBe('PK\x03\x04');
    const c = await download(w, w.dave, t.task.id, job.id, 'csv').expect(200);
    const text = (c.body as Buffer).toString('utf8');
    expect(sha(c.body as Buffer)).toBe(csv.sha256);
    expect(text).toContain('1416.20');
    expect(text).toContain("'=cmd");
    const ids = await w.db.su.query<{ artifact_id: string }>(
      `SELECT artifact_id FROM artifact_production_outputs WHERE job_id = $1`,
      [job.id],
    );
    for (const r of ids.rows) await w.dave.get(`/v1/artifacts/${r.artifact_id}`, w.h).expect(404);
  });

  it('offers the validated workbook as task evidence without accepting the task', async () => {
    expect(job.evidenceId).not.toBeNull();
    const ev = TaskEvidence.parse(
      (await w.dave.get(`/v1/tasks/${t.task.id}/evidence`, w.h).expect(200)).body,
    );
    const offered = ev.evidence.find((e) => e.id === job.evidenceId)!;
    expect(offered).toMatchObject({ evidenceType: 'artifact_production' });
    const task = await w.db.su.query<{ state: string }>(`SELECT state FROM tasks WHERE id = $1`, [
      t.task.id,
    ]);
    expect(task.rows[0]!.state).toBe('in_review');
  });

  it('records a reader receipt and compares it with the expected and edited values', async () => {
    const wb = job.outputs.find((o) => o.role === 'workbook')!;
    const recalculated = {
      'Summary!B2': '100.0',
      'Summary!B3': '0.05',
      'Summary!B4': '1200.61',
      'Summary!B5': '115.55',
      'Summary!B6': '1416.2',
      'Summary!C2': '1',
      'Summary!C3': '1',
      'Summary!C4': '2',
      'Summary!C5': '2',
      'Summary!C6': '6',
    };
    const receipt = {
      outputSha256: wb.sha256,
      reader: { name: 'test reader', version: '1' },
      recalculated,
      editReopen: {
        cell: 'Orders!E2',
        value: '1300.5',
        afterReopen: { ...recalculated, 'Summary!B4': '1300.61', 'Summary!B6': '1516.2' },
        chartRanges: ['Summary!$A$2:$A$5', 'Summary!$B$2:$B$5'],
      },
    };
    const wrong = ArtifactProduction.parse(
      (
        await w.dave
          .post(
            `${base(t.task.id)}/${job.id}/reader-receipts`,
            { ...receipt, recalculated: { ...receipt.recalculated, 'Summary!B6': '1416.21' } },
            w.h,
          )
          .expect(201)
      ).body,
    );
    expect(wrong.readerReceipts[0]).toMatchObject({ outcome: 'failed' });
    expect(wrong.readerReceipts[0]!.mismatches.join(' ')).toContain('Summary!B6');
    expect(wrong.independentlyAccepted).toBe(false);
    const right = ArtifactProduction.parse(
      (await w.dave.post(`${base(t.task.id)}/${job.id}/reader-receipts`, receipt, w.h).expect(201))
        .body,
    );
    const latest = right.readerReceipts.find((r) => r.id !== wrong.readerReceipts[0]!.id)!;
    expect(latest.mismatches).toEqual([]);
    expect(latest.outcome).toBe('passed');
    expect(right.independentlyAccepted).toBe(true);
    // A receipt for other bytes is refused.
    const other = await w.dave
      .post(
        `${base(t.task.id)}/${job.id}/reader-receipts`,
        { ...receipt, outputSha256: `sha256:${'0'.repeat(64)}` },
        w.h,
      )
      .expect(409);
    expect(other.body.code).toBe('artifact_production_inactive');
  });

  // Runs only where the independent Python reader is installed (see scripts/independent-workbook-reader.py).
  it.skipIf(!process.env.AICOS_XLSX_READER_PYTHON)(
    'is opened, recalculated, edited and reopened by an independent reader',
    async () => {
      const res = await download(w, w.dave, t.task.id, job.id, 'workbook').expect(200);
      const dir = mkdtempSync(join(tmpdir(), 'aicos-xlsx-'));
      const file = join(dir, 'orders.xlsx');
      writeFileSync(file, res.body as Buffer);
      const out = JSON.parse(
        execFileSync(process.env.AICOS_XLSX_READER_PYTHON!, [
          'scripts/independent-workbook-reader.py',
          file,
          'Orders',
          'E2',
          '1300.5',
        ]).toString(),
      );
      const wb = job.outputs.find((o) => o.role === 'workbook')!;
      const r = ArtifactProduction.parse(
        (
          await w.dave
            .post(
              `${base(t.task.id)}/${job.id}/reader-receipts`,
              {
                outputSha256: wb.sha256,
                reader: out.reader,
                recalculated: out.recalculated,
                editReopen: {
                  cell: out.edit.cell,
                  value: out.edit.value,
                  afterReopen: out.afterReopen,
                  chartRanges: out.chartRanges,
                },
              },
              w.h,
            )
            .expect(201)
        ).body,
      );
      expect(r.readerReceipts.at(-1)).toMatchObject({ outcome: 'passed', mismatches: [] });
    },
  );
});

describe('refusals and recovery', () => {
  it('replays a confirm by key and refuses a reused key with another request', async () => {
    const p = await previewOf(w, w.alice, t.task.id, body);
    const key = 'replay-key-0001';
    const [a, b] = await Promise.all([
      confirm(w, w.alice, t.task.id, body, p.previewSha256, key),
      confirm(w, w.alice, t.task.id, body, p.previewSha256, key),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.id).toBe(b.body.id);
    const other = { ...body, spreadsheet: { ...body.spreadsheet, csv: false } };
    const p2 = await previewOf(w, w.alice, t.task.id, other);
    await confirm(w, w.alice, t.task.id, other, p2.previewSha256, key).expect(422);
  });

  it('refuses a stale preview and an old task version', async () => {
    const changed = { ...body, spreadsheet: { ...body.spreadsheet, decimals: 3 } };
    const p = await previewOf(w, w.alice, t.task.id, body);
    const res = await confirm(w, w.alice, t.task.id, changed, p.previewSha256).expect(412);
    expect(res.body.code).toBe('artifact_production_preview_stale');
    const old = request(w, t.version - 1, input.evidenceId);
    const r2 = await w.alice.post(`${base(t.task.id)}/preview`, old, w.h).expect(412);
    expect(r2.body.code).toBe('artifact_production_preview_stale');
  });

  it('refuses macro-bearing and archive inputs, and invalid typed values', async () => {
    const macro = await inputEvidence(
      w,
      t.run.id,
      Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.from('xl/vbaProject.bin')]),
    );
    const r = await w.alice
      .post(`${base(t.task.id)}/preview`, request(w, t.version, macro.evidenceId), w.h)
      .expect(409);
    expect(r.body.code).toBe('artifact_production_unavailable');
    expect(r.body.errors[0].message).toBe('macro_bearing');
    const zip = await inputEvidence(w, t.run.id, Buffer.from('PK\x03\x04plain archive'));
    const z = await w.alice
      .post(`${base(t.task.id)}/preview`, request(w, t.version, zip.evidenceId), w.h)
      .expect(409);
    expect(z.body.errors[0].message).toBe('unsupported_input');
    const bad = await inputEvidence(
      w,
      t.run.id,
      Buffer.from('order_id,region,ordered_on,quantity,amount\r\nA-1,North,2026-11-02,2,lots\r\n'),
    );
    const { job: failed } = await produce(
      w,
      w.alice,
      t.task.id,
      request(w, t.version, bad.evidenceId),
    );
    expect(failed).toMatchObject({ state: 'production_failed', outputs: [], evidenceId: null });
    expect(failed.failure!.reason).toBe('invalid_value');
  });

  it('refuses a request it cannot meet: requested totals that disagree with the source', async () => {
    const wrong = request(w, t.version, input.evidenceId, {
      spreadsheet: { ...body.spreadsheet, expectedTotal: '1416.21' },
    });
    const { job: j } = await produce(w, w.alice, t.task.id, wrong);
    expect(j.state).toBe('validation_failed');
    expect(j.validation!.checks.find((c) => c.id === 'requested_totals')!.outcome).toBe('failed');
    expect(j.evidenceId).toBeNull();
  });

  it('refuses private routing and joins rather than running elsewhere', async () => {
    const r = await w.alice
      .post(
        `${base(t.task.id)}/preview`,
        request(w, t.version, input.evidenceId, { location: 'private_worker' }),
        w.h,
      )
      .expect(409);
    expect(r.body.code).toBe('artifact_production_route_unqualified');
    const join = await w.alice
      .post(
        `${base(t.task.id)}/preview`,
        request(w, t.version, input.evidenceId, {
          inputs: [{ evidenceId: input.evidenceId }, { evidenceId: input.evidenceId }],
        }),
        w.h,
      )
      .expect(409);
    expect(join.body.errors[0].message).toBe('join_not_supported');
  });

  it('shows a lost worker and recovers it with one fenced retry under duplicate requests', async () => {
    const lost = await lostJob(w, job.id);
    const seen = ArtifactProduction.parse(
      (await w.dave.get(`${base(t.task.id)}/${lost}`, w.h).expect(200)).body,
    );
    expect(seen).toMatchObject({ state: 'worker_lost', attempt: 1, outputs: [] });
    const [a, b] = await Promise.all([
      w.alice.post(`${base(t.task.id)}/${lost}/attempts`, {}, w.h),
      w.alice.post(`${base(t.task.id)}/${lost}/attempts`, {}, w.h),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const done = ArtifactProduction.parse(
      (await w.dave.get(`${base(t.task.id)}/${lost}`, w.h).expect(200)).body,
    );
    expect(done.state).toBe('validated');
    expect(done.attempt).toBe(2);
    expect(done.attempts.map((x) => x.outcome)).toEqual(['lost', 'completed']);
    expect(done.outputs.filter((o) => o.role === 'workbook')).toHaveLength(1);
    // Identical input and spec produce identical bytes.
    expect(done.outputs.find((o) => o.role === 'workbook')!.sha256).toBe(
      job.outputs.find((o) => o.role === 'workbook')!.sha256,
    );
    await w.alice.post(`${base(t.task.id)}/${lost}/attempts`, {}, w.h).expect(409);
  });
});
