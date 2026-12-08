import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { ArtifactProduction } from '@aicos/contracts';
import { asRuntime } from '../support/db.js';
import {
  memberVersion,
  previewWorld,
  reviewed,
  type PreviewWorld,
} from '../support/criterion-preview.js';
import {
  base,
  confirm,
  download,
  inputEvidence,
  ORDERS,
  previewOf,
  produce,
  request,
} from '../support/artifact-production.js';

/**
 * Cowork 23a security (ADR-0238): a production is previewed, confirmed, retried, downloaded and
 * receipted only by a caller who may do so in this tenant now, through the task it belongs to.
 * Another tenant sees nothing; auditors read but never produce or receipt; a suspended member
 * loses everything until reinstated; mismatched task and job ids and unbound inputs fail; the raw
 * artifact URL never serves a workbook output.
 */
let w: PreviewWorld;
let a: Awaited<ReturnType<typeof reviewed>>;
let b: Awaited<ReturnType<typeof reviewed>>;
let body: ReturnType<typeof request>;
let job: z.infer<typeof ArtifactProduction>;
beforeAll(async () => {
  w = await previewWorld('spreadsheet-production-sec');
  a = await reviewed(w, 'Totals A');
  b = await reviewed(w, 'Totals B');
  const input = await inputEvidence(w, a.run.id, Buffer.from(ORDERS));
  body = request(w, a.version, input.evidenceId);
  ({ job } = await produce(w, w.alice, a.task.id, body));
  expect(job.state).toBe('validated');
}, 120_000);
afterAll(async () => {
  await w?.api.close();
  await w?.db.drop();
});

const paths = () => [
  `${base(a.task.id)}`,
  `${base(a.task.id)}/${job.id}`,
  `${base(a.task.id)}/${job.id}/outputs/workbook`,
  `${base(a.task.id)}/${job.id}/outputs/csv`,
];

describe('spreadsheet production authority', () => {
  it('requires a session and a tenant', async () => {
    for (const p of paths()) {
      expect((await w.api.anon.get(p, w.h)).status).toBe(401);
      expect((await w.dave.get(p)).status).toBeGreaterThanOrEqual(400);
    }
    expect((await w.api.anon.post(`${base(a.task.id)}/preview`, body, w.h)).status).toBe(401);
  });

  it('hides productions from another tenant, whatever tenant header it sends', async () => {
    for (const h of [w.h, { 'X-Tenant-Id': w.other }]) {
      for (const p of paths()) expect([403, 404]).toContain((await w.bob.get(p, h)).status);
      expect([403, 404]).toContain(
        (await w.bob.post(`${base(a.task.id)}/preview`, body, h)).status,
      );
      expect([403, 404]).toContain(
        (await w.bob.post(`${base(a.task.id)}/${job.id}/attempts`, {}, h)).status,
      );
    }
    const bobId = (await w.bob.get('/v1/me').expect(200)).body.id as string;
    for (const table of [
      'artifact_production_jobs',
      'artifact_production_outputs',
      'artifact_production_validations',
      'artifact_production_inputs',
    ]) {
      const seen = await asRuntime(w.db.runtimeUrl, { tenantId: w.other, userId: bobId }, (c) =>
        c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`),
      );
      expect(seen.rows[0]!.n).toBe(0);
    }
  });

  it('lets the auditor read and download but not produce, retry or receipt', async () => {
    await w.carol.get(`${base(a.task.id)}/${job.id}`, w.h).expect(200);
    await download(w, w.carol, a.task.id, job.id, 'workbook').expect(200);
    await w.carol.post(`${base(a.task.id)}/preview`, body, w.h).expect(403);
    const p = await previewOf(w, w.alice, a.task.id, body);
    await confirm(w, w.carol, a.task.id, body, p.previewSha256).expect(403);
    await w.carol.post(`${base(a.task.id)}/${job.id}/attempts`, {}, w.h).expect(403);
    const wb = job.outputs.find((o) => o.role === 'workbook')!;
    await w.carol
      .post(
        `${base(a.task.id)}/${job.id}/reader-receipts`,
        {
          outputSha256: wb.sha256,
          reader: { name: 'x', version: '1' },
          recalculated: {},
          editReopen: { cell: 'Orders!E2', value: '1', afterReopen: {}, chartRanges: [] },
        },
        w.h,
      )
      .expect(403);
  });

  it('refuses a suspended member everything until reinstated', async () => {
    await w.dave.get(`${base(a.task.id)}/${job.id}`, w.h).expect(200);
    await w.alice
      .post(
        `/v1/tenants/${w.tenant}/members/${w.ids.dave}/suspension`,
        { reason: 'Away' },
        { 'If-Match': `"${await memberVersion(w, w.ids.dave!)}"` },
      )
      .expect(200);
    for (const p of paths()) expect([403, 404]).toContain((await w.dave.get(p, w.h)).status);
    expect([403, 404]).toContain(
      (await w.dave.post(`${base(a.task.id)}/preview`, body, w.h)).status,
    );
    await w.alice
      .post(
        `/v1/tenants/${w.tenant}/members/${w.ids.dave}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${await memberVersion(w, w.ids.dave!)}"` },
      )
      .expect(200);
    await w.dave.get(`${base(a.task.id)}/${job.id}`, w.h).expect(200);
  });

  it('refuses mismatched task and job ids, and an input that is not this task’s evidence', async () => {
    await w.alice.get(`${base(b.task.id)}/${job.id}`, w.h).expect(404);
    await download(w, w.alice, b.task.id, job.id, 'workbook').expect(404);
    await w.alice.post(`${base(b.task.id)}/${job.id}/attempts`, {}, w.h).expect(404);
    await w.alice.get(`${base(a.task.id)}/${randomUUID()}`, w.h).expect(404);
    expect([400, 404]).toContain(
      (await w.alice.get(`${base(a.task.id)}/${job.id}/outputs/macro`, w.h)).status,
    );
    // Task A's evidence offered against task B's criterion.
    const cross = request(w, b.version, body.inputs[0]!.evidenceId);
    expect([403, 404, 409]).toContain(
      (await w.alice.post(`${base(b.task.id)}/preview`, cross, w.h)).status,
    );
    // Authority comes from the path and session, never the body.
    await w.alice
      .post(`${base(a.task.id)}/preview`, { ...body, tenantId: w.other }, w.h)
      .expect(400);
  });

  it('refuses an employee of no company the task belongs to', async () => {
    const r = await w.alice
      .post(`${base(a.task.id)}/preview`, { ...body, agentId: randomUUID() }, w.h)
      .expect(400);
    expect(r.body.errors[0].path).toBe('agentId');
  });

  it('never serves a workbook output through the raw artifact URL', async () => {
    const rows = await w.db.su.query<{ artifact_id: string }>(
      `SELECT artifact_id FROM artifact_production_outputs WHERE job_id = $1`,
      [job.id],
    );
    expect(rows.rows).toHaveLength(2);
    for (const r of rows.rows) {
      await w.alice.get(`/v1/artifacts/${r.artifact_id}`, w.h).expect(404);
    }
  });

  it('refuses an Idempotency-Key reused with another request, and a missing key', async () => {
    const p = await previewOf(w, w.alice, a.task.id, body);
    const key = randomUUID();
    await confirm(w, w.alice, a.task.id, body, p.previewSha256, key).expect(201);
    const other = { ...body, spreadsheet: { ...body.spreadsheet, dedupe: false } };
    const p2 = await previewOf(w, w.alice, a.task.id, other);
    await confirm(w, w.alice, a.task.id, other, p2.previewSha256, key).expect(422);
    await w.alice
      .post(base(a.task.id), { ...body, previewSha256: p.previewSha256 }, w.h)
      .expect(400);
  });
});
