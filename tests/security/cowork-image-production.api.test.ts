import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { ImageProduction } from '@aicos/contracts';
import { asRuntime } from '../support/db.js';
import {
  memberVersion,
  previewWorld,
  reviewed,
  type PreviewWorld,
} from '../support/criterion-preview.js';
import { base } from '../support/artifact-production.js';
import {
  fixture,
  imageConfirm,
  imageDownload,
  imageEvidence,
  imagePreview,
  imageRequest,
  modelSpec,
  produceImages,
} from '../support/image-production.js';

/**
 * Cowork 23b security (ADR-0238 addendum): image jobs are previewed, confirmed, retried,
 * downloaded and receipted only by a caller who may do so in this tenant now, through the task
 * they belong to. Another tenant sees nothing; auditors read but never produce, generate or
 * receipt; a suspended member loses everything until reinstated; mismatched task, job and output
 * ids and foreign inputs fail; the raw artifact URL never serves a production image.
 */
let w: PreviewWorld;
let a: Awaited<ReturnType<typeof reviewed>>;
let b: Awaited<ReturnType<typeof reviewed>>;
let body: ReturnType<typeof imageRequest>;
let job: z.infer<typeof ImageProduction>;
let output: string;
beforeAll(async () => {
  w = await previewWorld('image-production-sec');
  a = await reviewed(w, 'Images A');
  b = await reviewed(w, 'Images B');
  const input = await imageEvidence(w, a.run.id, fixture('known-gradient.png'));
  body = imageRequest(w, a.version, [input.evidenceId], {
    process: { crop: null, resize: { width: 16, height: 16, fit: 'inside' } },
  });
  ({ job } = await produceImages(w, w.alice, a.task.id, body));
  expect(job.state).toBe('validated');
  output = job.items[0]!.output!.id;
}, 120_000);
afterAll(async () => {
  await w?.api.close();
  await w?.db.drop();
});

const paths = () => [
  `${base(a.task.id)}`,
  `${base(a.task.id)}/image-operations`,
  `${base(a.task.id)}/${job.id}`,
  `${base(a.task.id)}/${job.id}/outputs/image/${output}`,
];
const receipt = () => ({
  outputId: output,
  outputSha256: job.items[0]!.output!.sha256,
  reader: { name: 'viewer', version: '1' },
  operation: 'open_render',
  observed: { format: 'png', width: 16, height: 12 },
  losses: [],
});

describe('image production authority', () => {
  it('requires a session and a tenant', async () => {
    for (const p of paths()) {
      expect((await w.api.anon.get(p, w.h)).status).toBe(401);
      expect((await w.dave.get(p)).status).toBeGreaterThanOrEqual(400);
    }
    expect((await w.api.anon.post(`${base(a.task.id)}/preview`, body, w.h)).status).toBe(401);
  });

  it('hides image jobs from another tenant, whatever tenant header it sends', async () => {
    for (const h of [w.h, { 'X-Tenant-Id': w.other }]) {
      for (const p of paths()) expect([403, 404]).toContain((await w.bob.get(p, h)).status);
      expect([403, 404]).toContain(
        (await w.bob.post(`${base(a.task.id)}/preview`, body, h)).status,
      );
      expect([403, 404]).toContain(
        (await w.bob.post(`${base(a.task.id)}/${job.id}/attempts`, {}, h)).status,
      );
      expect([403, 404]).toContain(
        (await w.bob.post(`${base(a.task.id)}/${job.id}/reader-receipts`, receipt(), h)).status,
      );
    }
    const bobId = (await w.bob.get('/v1/me').expect(200)).body.id as string;
    for (const table of [
      'artifact_production_jobs',
      'artifact_production_outputs',
      'artifact_production_validations',
      'artifact_production_reader_receipts',
    ]) {
      const seen = await asRuntime(w.db.runtimeUrl, { tenantId: w.other, userId: bobId }, (c) =>
        c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`),
      );
      expect(seen.rows[0]!.n).toBe(0);
    }
  });

  it('lets the auditor read and download but not process, generate, retry or receipt', async () => {
    await w.carol.get(`${base(a.task.id)}/${job.id}`, w.h).expect(200);
    await imageDownload(w, w.carol, a.task.id, job.id, output).expect(200);
    await w.carol.post(`${base(a.task.id)}/preview`, body, w.h).expect(403);
    const generate = imageRequest(
      w,
      a.version,
      [body.inputs[0]!.evidenceId],
      modelSpec('generate', 1),
    );
    await w.carol.post(`${base(a.task.id)}/preview`, generate, w.h).expect(403);
    const p = await imagePreview(w, w.alice, a.task.id, body);
    await imageConfirm(w, w.carol, a.task.id, body, p.previewSha256).expect(403);
    await w.carol.post(`${base(a.task.id)}/${job.id}/attempts`, {}, w.h).expect(403);
    await w.carol.post(`${base(a.task.id)}/${job.id}/reader-receipts`, receipt(), w.h).expect(403);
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
      (await w.dave.post(`${base(a.task.id)}/${job.id}/reader-receipts`, receipt(), w.h)).status,
    );
    await w.alice
      .post(
        `/v1/tenants/${w.tenant}/members/${w.ids.dave}/reinstatement`,
        { reason: 'Back' },
        { 'If-Match': `"${await memberVersion(w, w.ids.dave!)}"` },
      )
      .expect(200);
    await imageDownload(w, w.dave, a.task.id, job.id, output).expect(200);
  });

  it('refuses mismatched task, job and output ids, and an input that is not this task’s evidence', async () => {
    await w.alice.get(`${base(b.task.id)}/${job.id}`, w.h).expect(404);
    await imageDownload(w, w.alice, b.task.id, job.id, output).expect(404);
    await imageDownload(w, w.alice, a.task.id, job.id, randomUUID()).expect(404);
    await imageDownload(w, w.alice, a.task.id, randomUUID(), output).expect(404);
    await w.alice.get(`${base(a.task.id)}/${job.id}/outputs/document/${output}`, w.h).expect(404);
    await w.alice.post(`${base(b.task.id)}/${job.id}/attempts`, {}, w.h).expect(404);
    await w.alice.post(`${base(b.task.id)}/${job.id}/reader-receipts`, receipt(), w.h).expect(404);
    // Task A's image offered against task B's criterion.
    const cross = imageRequest(w, b.version, [body.inputs[0]!.evidenceId]);
    expect([403, 404, 409]).toContain(
      (await w.alice.post(`${base(b.task.id)}/preview`, cross, w.h)).status,
    );
    // Authority comes from the path and session, never the body.
    await w.alice
      .post(`${base(a.task.id)}/preview`, { ...body, tenantId: w.other }, w.h)
      .expect(400);
    const r = await w.alice
      .post(`${base(a.task.id)}/preview`, { ...body, agentId: randomUUID() }, w.h)
      .expect(400);
    expect(r.body.errors[0].path).toBe('agentId');
  });

  it('never serves a production image through the raw artifact URL', async () => {
    const rows = await w.db.su.query<{ artifact_id: string }>(
      `SELECT artifact_id FROM artifact_production_outputs WHERE job_id = $1`,
      [job.id],
    );
    expect(rows.rows).toHaveLength(1);
    for (const r of rows.rows) await w.alice.get(`/v1/artifacts/${r.artifact_id}`, w.h).expect(404);
  });

  it('refuses a reused Idempotency-Key with another request, and a missing key', async () => {
    const p = await imagePreview(w, w.alice, a.task.id, body);
    const key = randomUUID();
    await imageConfirm(w, w.alice, a.task.id, body, p.previewSha256, key).expect(201);
    const other = imageRequest(w, a.version, [body.inputs[0]!.evidenceId]);
    const p2 = await imagePreview(w, w.alice, a.task.id, other);
    await imageConfirm(w, w.alice, a.task.id, other, p2.previewSha256, key).expect(422);
    await w.alice
      .post(base(a.task.id), { ...body, previewSha256: p.previewSha256 }, w.h)
      .expect(400);
  });

  it('refuses a receipt for an output of another job or a different digest', async () => {
    const { job: second } = await produceImages(w, w.alice, a.task.id, body);
    const url = `${base(a.task.id)}/${second.id}/reader-receipts`;
    expect((await w.dave.post(url, receipt(), w.h).expect(409)).body.code).toBe(
      'artifact_production_inactive',
    );
    const mine = second.items[0]!.output!;
    await w.dave
      .post(url, { ...receipt(), outputId: mine.id, outputSha256: `sha256:${'d'.repeat(64)}` }, w.h)
      .expect(409);
  });
});
