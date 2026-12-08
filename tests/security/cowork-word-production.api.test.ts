import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { WordProduction } from '@aicos/contracts';
import { asRuntime } from '../support/db.js';
import {
  memberVersion,
  previewWorld,
  reviewed,
  type PreviewWorld,
} from '../support/criterion-preview.js';
import {
  base,
  downloadWord,
  fixture,
  FORM,
  produceWord,
  sourceEvidence,
  templateEvidence,
  wordConfirm,
  wordPreview,
  wordRequest,
} from '../support/word-production.js';

/**
 * Cowork 23c security (ADR-0238 addendum): a Word document or form is previewed, confirmed,
 * retried, downloaded and receipted only by a caller who may do so in this tenant now, through the
 * task it belongs to. Another tenant sees nothing; auditors read but never produce or receipt; a
 * suspended member loses everything until reinstated; mismatched task, job and role fail; another
 * task's template is not an input here; the raw artifact URL never serves a Word output.
 */
let w: PreviewWorld;
let a: Awaited<ReturnType<typeof reviewed>>;
let b: Awaited<ReturnType<typeof reviewed>>;
let body: ReturnType<typeof wordRequest>;
let job: z.infer<typeof WordProduction>;
let foreignTemplate: string;
beforeAll(async () => {
  w = await previewWorld('word-production-sec');
  a = await reviewed(w, 'Form A');
  b = await reviewed(w, 'Form B');
  const source = await sourceEvidence(w, a.run.id);
  body = wordRequest(w, a.version, [source.evidenceId], FORM);
  ({ job } = await produceWord(w, w.alice, a.task.id, body));
  expect(job.state).toBe('validated');
  foreignTemplate = (await templateEvidence(w, b.run.id, fixture('template.docx'))).evidenceId;
}, 120_000);
afterAll(async () => {
  await w?.api.close();
  await w?.db.drop();
});

const paths = () => [
  `${base(a.task.id)}`,
  `${base(a.task.id)}/${job.id}`,
  `${base(a.task.id)}/${job.id}/outputs/form`,
];

const receipt = () => ({
  outputSha256: job.outputs[0]!.sha256,
  reader: { name: 'x', version: '1' },
  operation: 'fill_form',
  observation: {
    opened: { headings: ['Supplier'], fieldIds: [], tables: 1 },
    edit: {
      paragraph: { sectionId: 'supplier', index: 0, text: 'x' },
      tableCell: { sectionId: 'supplier', row: 0, column: 0, text: 'x' },
    },
    fill: {},
    afterReopen: {
      headings: [],
      fieldIds: [],
      tables: 1,
      paragraph: 'x',
      tableCell: 'x',
      fields: {},
    },
  },
  losses: [],
});

describe('word production authority', () => {
  it('requires a session and a tenant', async () => {
    for (const p of paths()) {
      expect((await w.api.anon.get(p, w.h)).status).toBe(401);
      expect((await w.dave.get(p)).status).toBeGreaterThanOrEqual(400);
    }
    expect((await w.api.anon.post(`${base(a.task.id)}/preview`, body, w.h)).status).toBe(401);
  });

  it('hides Word productions from another tenant, whatever tenant header it sends', async () => {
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
      'artifact_production_inputs',
      'artifact_production_reader_receipts',
    ]) {
      const seen = await asRuntime(w.db.runtimeUrl, { tenantId: w.other, userId: bobId }, (c) =>
        c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`),
      );
      expect(seen.rows[0]!.n).toBe(0);
    }
  });

  it('lets the auditor read and download but not produce, retry or receipt', async () => {
    await w.carol.get(`${base(a.task.id)}/${job.id}`, w.h).expect(200);
    await downloadWord(w, w.carol, a.task.id, job.id, 'form').expect(200);
    await w.carol.post(`${base(a.task.id)}/preview`, body, w.h).expect(403);
    const p = await wordPreview(w, w.alice, a.task.id, body);
    await wordConfirm(w, w.carol, a.task.id, body, p.previewSha256).expect(403);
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
    await w.dave.get(`${base(a.task.id)}/${job.id}`, w.h).expect(200);
  });

  it('refuses mismatched task, job and role, and authority from the body', async () => {
    await w.alice.get(`${base(b.task.id)}/${job.id}`, w.h).expect(404);
    await downloadWord(w, w.alice, b.task.id, job.id, 'form').expect(404);
    await downloadWord(w, w.alice, a.task.id, job.id, 'document').expect(404);
    await w.alice.post(`${base(b.task.id)}/${job.id}/attempts`, {}, w.h).expect(404);
    await w.alice.post(`${base(b.task.id)}/${job.id}/reader-receipts`, receipt(), w.h).expect(404);
    await w.alice.get(`${base(a.task.id)}/${randomUUID()}`, w.h).expect(404);
    await w.alice
      .post(`${base(a.task.id)}/preview`, { ...body, tenantId: w.other }, w.h)
      .expect(400);
    await w.alice.post(`${base(a.task.id)}/preview`, { ...body, spreadsheet: {} }, w.h).expect(400);
  });

  it('refuses another task’s template as an input here', async () => {
    const cross = wordRequest(w, a.version, [body.inputs[0]!.evidenceId, foreignTemplate], FORM);
    expect([403, 404, 409]).toContain(
      (await w.alice.post(`${base(a.task.id)}/preview`, cross, w.h)).status,
    );
  });

  it('refuses an employee of no company the task belongs to', async () => {
    const r = await w.alice
      .post(`${base(a.task.id)}/preview`, { ...body, agentId: randomUUID() }, w.h)
      .expect(400);
    expect(r.body.errors[0].path).toBe('agentId');
  });

  it('never serves a Word output through the raw artifact URL', async () => {
    const rows = await w.db.su.query<{ artifact_id: string }>(
      `SELECT artifact_id FROM artifact_production_outputs WHERE job_id = $1`,
      [job.id],
    );
    expect(rows.rows).toHaveLength(1);
    for (const r of rows.rows) await w.alice.get(`/v1/artifacts/${r.artifact_id}`, w.h).expect(404);
  });

  it('never lets a late or duplicate completion add a second Word output', async () => {
    // A finished job leases nothing more, so no new attempt can complete it.
    const r = await w.alice.post(`${base(a.task.id)}/${job.id}/attempts`, {}, w.h).expect(409);
    expect(r.body.code).toBe('artifact_production_inactive');
    // Even a write that slipped past the lease fence cannot add a second output for the role.
    const aliceId = (await w.alice.get('/v1/me').expect(200)).body.id as string;
    const err = await asRuntime(w.db.runtimeUrl, { tenantId: w.tenant, userId: aliceId }, (c) =>
      c.query(
        `INSERT INTO artifact_production_outputs
           (tenant_id,company_id,job_id,attempt,role,artifact_id,sha256,size_bytes,mime,producer_build)
         SELECT tenant_id,company_id,job_id,attempt,role,artifact_id,sha256,size_bytes,mime,producer_build
           FROM artifact_production_outputs WHERE job_id = $1`,
        [job.id],
      ),
    ).catch((e: { code?: string }) => e);
    expect((err as { code?: string }).code).toBe('23505');
  });

  it('refuses an Idempotency-Key reused with another request, and a missing key', async () => {
    const p = await wordPreview(w, w.alice, a.task.id, body);
    const key = randomUUID();
    await wordConfirm(w, w.alice, a.task.id, body, p.previewSha256, key).expect(201);
    const other = { ...body, word: { ...FORM, title: 'Other' } };
    const p2 = await wordPreview(w, w.alice, a.task.id, other);
    await wordConfirm(w, w.alice, a.task.id, other, p2.previewSha256, key).expect(422);
    await w.alice
      .post(base(a.task.id), { ...body, previewSha256: p.previewSha256 }, w.h)
      .expect(400);
  });
});
