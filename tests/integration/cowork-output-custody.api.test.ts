import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ArtifactProduction } from '@aicos/contracts';
import { asRuntime } from '../support/db.js';
import { previewWorld, reviewed, type PreviewWorld } from '../support/criterion-preview.js';
import {
  base,
  download,
  inputEvidence,
  ORDERS,
  produce,
  request,
} from '../support/artifact-production.js';

/**
 * Migration 0239 part 2 (ADR-0245): the shared media/output-custody section. A legacy XLSX job is
 * produced through the API exactly as before; then records of the new shape (an image job at a
 * qualified private location, two identified outputs, stated losses and a reader observation
 * bound to the delivered digest) are arranged beside it as a producer would write them. Both are
 * read together under row security; the legacy download URL and its meaning are unchanged.
 */
let w: PreviewWorld;
let legacy: ArtifactProduction;
let imageJob: string;
const outputs: { id: string; sha: string }[] = [];

const sha = (b: Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const q = async <T extends object>(sql: string, args: unknown[] = []) =>
  (await w.db.su.query(sql, args)).rows as T[];

beforeAll(async () => {
  w = await previewWorld('output-custody');
  const t = await reviewed(w, 'Regional order totals');
  const input = await inputEvidence(w, t.run.id, Buffer.from(ORDERS));
  ({ job: legacy } = await produce(w, w.alice, t.task.id, request(w, t.version, input.evidenceId)));
  // An image job beside it: same task and criterion, a qualified private installation.
  imageJob = (
    await q<{ id: string }>(
      `INSERT INTO artifact_production_jobs
         (tenant_id, company_id, project_id, task_id, task_version, criterion_position, criterion,
          format, agent_id, location, location_ref, producer_build, validator_build, limits, spec,
          preview_sha256, requested_by, idempotency_key, request_sha256)
       SELECT tenant_id, company_id, project_id, task_id, task_version, criterion_position,
              criterion, 'image', agent_id, 'private_installation', gen_random_uuid(),
              'image-producer@1', 'image-validator@1', limits, '{}'::jsonb, preview_sha256,
              requested_by, $2, request_sha256
         FROM artifact_production_jobs WHERE id = $1
       RETURNING id`,
      [legacy.id, `img-${randomUUID()}`],
    )
  )[0]!.id;
  await w.db.su.query(
    `INSERT INTO artifact_production_dispatches
       (tenant_id, company_id, job_id, attempt, lease_owner, lease_expires_at, outcome, finished_at)
     SELECT tenant_id, company_id, $1, 1, 'producer:test', now() + interval '1 minute',
            'completed', now()
       FROM artifact_production_jobs WHERE id = $1`,
    [imageJob],
  );
  for (const [ordinal, key] of [
    [0, 'cover'],
    [1, 'detail'],
  ] as const) {
    const bytes = Buffer.from(`not-really-a-png-${key}`);
    const art = (
      await q<{ id: string }>(
        `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes)
         SELECT tenant_id, company_id, 'production_image', 'image/webp', $2, $3, $4
           FROM artifact_production_jobs WHERE id = $1 RETURNING id`,
        [imageJob, sha(bytes), bytes.length, bytes],
      )
    )[0]!.id;
    const out = (
      await q<{ id: string }>(
        `INSERT INTO artifact_production_outputs
           (tenant_id, company_id, job_id, attempt, role, ordinal, output_key, artifact_id, sha256,
            size_bytes, mime, producer_build, losses)
         SELECT tenant_id, company_id, id, 1, 'image', $2, $3, $4, $5, $6, 'image/webp',
                'image-producer@1', $7::jsonb
           FROM artifact_production_jobs WHERE id = $1 RETURNING id`,
        [
          imageJob,
          ordinal,
          key,
          art,
          sha(bytes),
          bytes.length,
          JSON.stringify(ordinal ? [{ element: 'alpha', loss: 'flattened' }] : []),
        ],
      )
    )[0]!.id;
    outputs.push({ id: out, sha: sha(bytes) });
  }
}, 240_000);

afterAll(async () => {
  await w?.api.close();
  await w?.db.drop();
});

describe('0239 shared output custody', () => {
  it('keeps the legacy XLSX job, its outputs, receipts and download URL as they were', async () => {
    const row = await q<{ format: string; location: string; location_ref: string | null }>(
      `SELECT format, location, location_ref FROM artifact_production_jobs WHERE id = $1`,
      [legacy.id],
    );
    expect(row).toEqual([
      { format: 'xlsx', location: 'platform_network_denied', location_ref: null },
    ]);
    const outs = await q<{ role: string; ordinal: number; losses: unknown[] }>(
      `SELECT role, ordinal, losses FROM artifact_production_outputs WHERE job_id = $1 ORDER BY role`,
      [legacy.id],
    );
    expect(outs).toEqual([
      { role: 'csv', ordinal: 0, losses: [] },
      { role: 'workbook', ordinal: 0, losses: [] },
    ]);
    const res = await download(w, w.alice, legacy.taskId, legacy.id, 'workbook').expect(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    const got = ArtifactProduction.parse(
      (await w.alice.get(`${base(legacy.taskId)}/${legacy.id}`, w.h).expect(200)).body,
    );
    expect(got.state).toBe(legacy.state);
  });

  it('reads old and new records together under row security, and nothing from another tenant', async () => {
    const view = (tenantId: string, userId: string) =>
      asRuntime(w.db.runtimeUrl, { tenantId, userId }, async (c) => ({
        jobs: (
          await c.query(
            `SELECT format FROM artifact_production_jobs WHERE id = ANY($1) ORDER BY format`,
            [[legacy.id, imageJob]],
          )
        ).rows.map((r) => r.format as string),
        outputs: (
          await c.query(
            `SELECT role, ordinal, output_key FROM artifact_production_outputs
              WHERE job_id = ANY($1) ORDER BY role, ordinal`,
            [[legacy.id, imageJob]],
          )
        ).rows,
      }));
    const mine = await view(w.tenant, w.ids.alice!);
    expect(mine.jobs).toEqual(['image', 'xlsx']);
    expect(mine.outputs).toEqual([
      { role: 'csv', ordinal: 0, output_key: null },
      { role: 'image', ordinal: 0, output_key: 'cover' },
      { role: 'image', ordinal: 1, output_key: 'detail' },
      { role: 'workbook', ordinal: 0, output_key: null },
    ]);
    const bobId = (await w.bob.get('/v1/me').expect(200)).body.id as string;
    expect(await view(w.other, bobId)).toEqual({ jobs: [], outputs: [] });
  });

  it('binds a reader observation to the delivered digest', async () => {
    const insert = (digest: string, extra: Record<string, unknown> = {}) =>
      w.db.su.query(
        `INSERT INTO artifact_production_reader_receipts
           (tenant_id, company_id, job_id, output_id, output_sha256, reader, reader_version,
            outcome, mismatches, recorded_by, operation, observation, losses, recalculated,
            edit_reopen)
         SELECT tenant_id, company_id, id, $2, $3, 'libvips', '8.15', 'passed', '[]'::jsonb, $4,
                $5, $6::jsonb, '[]'::jsonb, $7::jsonb, $8::jsonb
           FROM artifact_production_jobs WHERE id = $1`,
        [
          imageJob,
          outputs[1]!.id,
          digest,
          w.ids.alice,
          extra.operation ?? 'open_render',
          JSON.stringify({ width: 640, height: 480 }),
          extra.recalculated ?? null,
          extra.editReopen ?? null,
        ],
      );
    await insert(outputs[1]!.sha);
    await expect(insert(outputs[0]!.sha)).rejects.toThrow(
      /artifact_production_reader_receipts_digest/,
    );
    // The workbook operation still needs its recalculation and edit/reopen results.
    await expect(
      insert(outputs[1]!.sha, { operation: 'workbook_recalculate_edit_reopen' }),
    ).rejects.toThrow(/artifact_production_reader_receipts_workbook/);
  });

  it('permits only the declared role, media type and member pairs', async () => {
    const out = (role: string, mime: string, ordinal = 5, job = imageJob) =>
      w.db.su.query(
        `INSERT INTO artifact_production_outputs
           (tenant_id, company_id, job_id, attempt, role, ordinal, artifact_id, sha256, size_bytes,
            mime, producer_build)
         SELECT o.tenant_id, o.company_id, $1, 1, $2, $4, o.artifact_id, o.sha256, o.size_bytes,
                $3, 'p@1'
           FROM artifact_production_outputs o WHERE o.id = $5`,
        [job, role, mime, ordinal, outputs[0]!.id],
      );
    await expect(out('image', 'application/pdf')).rejects.toThrow(/role_mime/);
    await expect(
      out('deck', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'),
    ).rejects.toThrow(/not produced by a image job/);
    await expect(out('image', 'image/webp', 0)).rejects.toThrow(
      /artifact_production_outputs_member/,
    );
    // A legacy role keeps exactly one output: its single-role URL still names one file.
    await expect(out('csv', 'text/csv; charset=utf-8', 1, legacy.id)).rejects.toThrow(
      /legacy_single/,
    );
    await expect(
      w.db.su.query(
        `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes)
         SELECT tenant_id, company_id, 'screenshot', 'application/pdf', $2, 1, '\\x00'
           FROM artifact_production_jobs WHERE id = $1`,
        [imageJob, sha(Buffer.from([0]))],
      ),
    ).rejects.toThrow(/artifacts_production_type/);
    await expect(
      w.db.su.query(`UPDATE artifact_production_jobs SET location_ref = NULL WHERE id = $1`, [
        imageJob,
      ]),
    ).rejects.toThrow(/location_ref/);
  });
});
