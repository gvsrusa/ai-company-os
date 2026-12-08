import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { ConversionProduction } from '@aicos/contracts';
import { asRuntime } from '../support/db.js';
import {
  memberVersion,
  previewWorld,
  reviewed,
  type PreviewWorld,
} from '../support/criterion-preview.js';
import { base, inputEvidence } from '../support/artifact-production.js';
import {
  conversionConfirm,
  conversionPreview,
  conversionRequest,
  convert,
  fixture,
  MARKDOWN_TO_PDF,
  output,
} from '../support/conversion-production.js';

/**
 * Cowork 23e security (ADR-0238 addendum): a conversion is previewed, confirmed, retried,
 * downloaded and receipted only by a caller who may do so in this tenant now, through the task it
 * belongs to. Another tenant sees nothing; auditors read but never convert or receipt; a suspended
 * member loses everything until reinstated; mismatched task and job ids and a foreign source
 * fail; authority never comes from the body; converted bytes never leave through the raw
 * artifact URL.
 */
let w: PreviewWorld;
let a: Awaited<ReturnType<typeof reviewed>>;
let b: Awaited<ReturnType<typeof reviewed>>;
let body: ReturnType<typeof conversionRequest>;
let job: z.infer<typeof ConversionProduction>;
beforeAll(async () => {
  w = await previewWorld('document-conversion-sec');
  a = await reviewed(w, 'Report A');
  b = await reviewed(w, 'Report B');
  const input = await inputEvidence(w, a.run.id, fixture('report.md'));
  body = conversionRequest(w, a.version, input.evidenceId, MARKDOWN_TO_PDF);
  ({ job } = await convert(w, w.alice, a.task.id, body));
  expect(job.state).toBe('validated');
}, 120_000);
afterAll(async () => {
  await w?.api.close();
  await w?.db.drop();
});

const paths = () => [
  `${base(a.task.id)}`,
  `${base(a.task.id)}/${job.id}`,
  `${base(a.task.id)}/${job.id}/outputs/pdf`,
];
const receipt = () => ({
  outputSha256: job.outputs[0]!.sha256,
  reader: { name: 'x', version: '1' },
  operation: 'compare_pages',
  observation: { pages: 1, text: '' },
});

describe('document conversion authority', () => {
  it('requires a session and a tenant', async () => {
    for (const p of paths()) {
      expect((await w.api.anon.get(p, w.h)).status).toBe(401);
      expect((await w.dave.get(p)).status).toBeGreaterThanOrEqual(400);
    }
    expect((await w.api.anon.post(`${base(a.task.id)}/preview`, body, w.h)).status).toBe(401);
  });

  it('hides conversions from another tenant, whatever tenant header it sends', async () => {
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

  it('lets the auditor read and download but not convert, retry or receipt', async () => {
    await w.carol.get(`${base(a.task.id)}/${job.id}`, w.h).expect(200);
    await output(w, w.carol, a.task.id, job.id, 'pdf').expect(200);
    await w.carol.post(`${base(a.task.id)}/preview`, body, w.h).expect(403);
    const p = await conversionPreview(w, w.alice, a.task.id, body);
    await conversionConfirm(w, w.carol, a.task.id, body, p.previewSha256).expect(403);
    await w.carol.post(`${base(a.task.id)}/${job.id}/attempts`, {}, w.h).expect(403);
    await w.carol
      .post(`${base(a.task.id)}/${job.id}/reader-receipts`, receipt(), w.h)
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
    await w.dave.get(`${base(a.task.id)}/${job.id}`, w.h).expect(200);
  });

  it('refuses mismatched task and job ids, other roles and a foreign source', async () => {
    await w.alice.get(`${base(b.task.id)}/${job.id}`, w.h).expect(404);
    await output(w, w.alice, b.task.id, job.id, 'pdf').expect(404);
    await output(w, w.alice, a.task.id, job.id, 'markdown').expect(404);
    await w.alice.post(`${base(b.task.id)}/${job.id}/attempts`, {}, w.h).expect(404);
    await w.alice.post(`${base(b.task.id)}/${job.id}/reader-receipts`, receipt(), w.h).expect(404);
    await w.alice.get(`${base(a.task.id)}/${randomUUID()}`, w.h).expect(404);
    // Task A's source offered against task B's criterion.
    const cross = conversionRequest(w, b.version, body.inputs[0]!.evidenceId, MARKDOWN_TO_PDF);
    expect([403, 404, 409]).toContain(
      (await w.alice.post(`${base(b.task.id)}/preview`, cross, w.h)).status,
    );
    // Authority comes from the path and session, never the body.
    await w.alice
      .post(`${base(a.task.id)}/preview`, { ...body, tenantId: w.other }, w.h)
      .expect(400);
    await w.alice
      .post(
        `${base(a.task.id)}/preview`,
        { ...body, conversion: { ...MARKDOWN_TO_PDF, companyId: randomUUID() } },
        w.h,
      )
      .expect(400);
    const r = await w.alice
      .post(`${base(a.task.id)}/preview`, { ...body, agentId: randomUUID() }, w.h)
      .expect(400);
    expect(r.body.errors[0].path).toBe('agentId');
  });

  it('never serves a converted output through the raw artifact URL', async () => {
    const rows = await w.db.su.query<{ artifact_id: string; kind: string }>(
      `SELECT o.artifact_id, a.kind FROM artifact_production_outputs o
         JOIN artifacts a ON a.id = o.artifact_id WHERE o.job_id = $1`,
      [job.id],
    );
    expect(rows.rows.map((r) => r.kind)).toEqual(['pdf']);
    for (const r of rows.rows) await w.alice.get(`/v1/artifacts/${r.artifact_id}`, w.h).expect(404);
  });

  it('refuses a reused Idempotency-Key with another request, and a missing key', async () => {
    const p = await conversionPreview(w, w.alice, a.task.id, body);
    const key = randomUUID();
    await conversionConfirm(w, w.alice, a.task.id, body, p.previewSha256, key).expect(201);
    const other = { ...body, conversion: { ...MARKDOWN_TO_PDF, title: 'Other' } };
    const p2 = await conversionPreview(w, w.alice, a.task.id, other);
    await conversionConfirm(w, w.alice, a.task.id, other, p2.previewSha256, key).expect(422);
    await w.alice
      .post(base(a.task.id), { ...body, previewSha256: p.previewSha256 }, w.h)
      .expect(400);
  });
});
