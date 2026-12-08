import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  ArtifactProduction,
  ImageProduction,
  ImageProductionOperations,
  ProductionJobList,
  TaskEvidence,
} from '@aicos/contracts';
import { previewWorld, reviewed, type PreviewWorld } from '../support/criterion-preview.js';
import {
  base,
  download,
  inputEvidence,
  lostJob,
  ORDERS,
  produce,
  request,
} from '../support/artifact-production.js';
import {
  fixture,
  imageConfirm,
  imageDownload,
  imageEvidence,
  imagePreview,
  imageRequest,
  LABELS,
  modelSpec,
  produceImages,
  readJpeg,
  readPng,
} from '../support/image-production.js';

/**
 * Cowork 23b (ADR-0238 addendum): process known images as a reviewed production batch and check
 * every delivered image with an independent reader (this suite's own PNG decoder and JPEG walk).
 * Real PostgreSQL under app_runtime, the native API and real Keycloak principals. Model
 * operations (generate, edit, recognize) have no qualified route in this build and must be
 * refused honestly: no job, no image, no text and no charge.
 */
type Job = z.infer<typeof ImageProduction>;
let w: PreviewWorld;
let t: Awaited<ReturnType<typeof reviewed>>;
let gradient: Awaited<ReturnType<typeof imageEvidence>>;
let photo: Awaited<ReturnType<typeof imageEvidence>>;
let alpha: Awaited<ReturnType<typeof imageEvidence>>;
let job: Job;
const crop = { x: 4, y: 2, width: 32, height: 24 };
const body = () =>
  imageRequest(w, t.version, [gradient.evidenceId, photo.evidenceId], {
    process: { crop, resize: null },
    expected: { width: 32, height: 24 },
  });
const digestOf = (b: Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const jobs = async () =>
  (
    await w.db.su.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM artifact_production_jobs WHERE task_id = $1`,
      [t.task.id],
    )
  ).rows[0]!.n;

beforeAll(async () => {
  w = await previewWorld('image-production');
  t = await reviewed(w, 'Product imagery');
  gradient = await imageEvidence(w, t.run.id, fixture('known-gradient.png'));
  photo = await imageEvidence(w, t.run.id, fixture('known-photo.jpg'));
  alpha = await imageEvidence(w, t.run.id, fixture('known-alpha.png'));
}, 120_000);
afterAll(async () => {
  await w?.api.close();
  await w?.db.drop();
});

describe('image operations', () => {
  it('lists processing as qualified and every model operation as unavailable, with reasons', async () => {
    const ops = ImageProductionOperations.parse(
      (await w.dave.get(`${base(t.task.id)}/image-operations`, w.h).expect(200)).body,
    ).operations;
    expect(ops.map((o) => [o.operation, o.state, o.code])).toEqual([
      ['process', 'available', null],
      ['generate', 'unavailable', 'image_generation_unavailable'],
      ['edit', 'unavailable', 'image_edit_unavailable'],
      ['recognize', 'unavailable', 'image_recognition_unavailable'],
    ]);
    expect(ops[0]).toMatchObject({ location: 'platform_network_denied', maxChargeMicros: 0 });
    for (const o of ops.slice(1)) expect(o.reason).toMatch(/Nothing was reserved, sent or charged/);
  });
});

describe('process a batch of images', () => {
  it('previews every reviewed value, output and loss before anything runs', async () => {
    const p = await imagePreview(w, w.alice, t.task.id, body());
    expect(p).toMatchObject({
      format: 'image',
      operation: 'process',
      location: 'platform_network_denied',
      employee: { id: w.agent.id },
      charge: { estimateMicros: 0, perImageMaxMicros: 0, batchMaxMicros: 0 },
      destination: { location: 'platform_network_denied' },
    });
    expect(p.inputs.map((i) => i.image)).toEqual([
      { format: 'png', width: 64, height: 48 },
      { format: 'jpeg', width: 64, height: 48 },
    ]);
    expect(p.inputs[1]!.source.sha256).toBe(digestOf(fixture('known-photo.jpg')));
    expect(p.items.map((i) => [i.output.width, i.output.height, i.output.mime])).toEqual([
      [32, 24, 'image/png'],
      [32, 24, 'image/png'],
    ]);
    expect(p.steps).toEqual(['crop 32×24 at (4, 2)', 'encode as PNG']);
    expect(p.checks.map((c) => c.id)).toContain('pixels');
    expect((await imagePreview(w, w.alice, t.task.id, body())).previewSha256).toBe(p.previewSha256);
    expect(await jobs()).toBe(0);
  });

  it('produces validated images that an independent reader confirms pixel for pixel', async () => {
    ({ job } = await produceImages(w, w.alice, t.task.id, body()));
    expect(job.state).toBe('validated');
    expect(job.attempts[0]).toMatchObject({
      attempt: 1,
      inputsRehashed: true,
      outcome: 'completed',
    });
    expect(job.charge).toMatchObject({ micros: 0, heldMicros: 0 });
    expect(job.items.map((i) => i.state)).toEqual(['validated', 'validated']);
    const source = readPng(fixture('known-gradient.png'));
    for (const it of job.items) {
      const o = it.output!;
      expect(it.validation!.checks.every((c) => c.outcome === 'passed')).toBe(true);
      expect(o.lineage).toEqual({
        sourceSha256: it.sourceSha256,
        operation: 'process',
        steps: ['crop 32×24 at (4, 2)', 'encode as PNG'],
      });
      expect(o.key).toBe(`item-${it.input + 1}`);
      const res = await imageDownload(w, w.dave, t.task.id, job.id, o.id).expect(200);
      expect(res.headers['content-type']).toBe('image/png');
      expect(res.headers['content-disposition']).toMatch(/^attachment/);
      const bytes = res.body as Buffer;
      expect(digestOf(bytes)).toBe(o.sha256);
      const out = readPng(bytes);
      expect([out.width, out.height]).toEqual([32, 24]);
      expect(
        out.chunks.filter((c) => ['tEXt', 'zTXt', 'iTXt', 'eXIf', 'iCCP'].includes(c)),
      ).toEqual([]);
      if (it.input === 0) {
        // Lossless: every pixel equals the source's pixel at the crop offset.
        for (let y = 0; y < 24; y++)
          for (let x = 0; x < 32; x++) {
            const s = ((y + crop.y) * source.width + (x + crop.x)) * 4;
            const d = (y * 32 + x) * 4;
            expect([...out.px.subarray(d, d + 4)]).toEqual([...source.px.subarray(s, s + 4)]);
          }
      }
    }
    expect(job.items[0]!.sourceSha256).toBe(digestOf(fixture('known-gradient.png')));
    expect(job.items[1]!.sourceSha256).toBe(digestOf(fixture('known-photo.jpg')));
  });

  it('converts to JPEG with a resize and states what is lost', async () => {
    const { job: j } = await produceImages(
      w,
      w.alice,
      t.task.id,
      imageRequest(w, t.version, [alpha.evidenceId], {
        process: { crop: null, resize: { width: 20, height: 20, fit: 'inside' } },
        output: { format: 'jpeg', quality: 85 },
      }),
    );
    expect(j.state).toBe('validated');
    const o = j.items[0]!.output!;
    expect(o.losses).toEqual(['alpha_dropped', 'resampled', 'lossy_compression']);
    expect([o.width, o.height, o.mime]).toEqual([20, 15, 'image/jpeg']);
    const bytes = (await imageDownload(w, w.alice, t.task.id, j.id, o.id).expect(200))
      .body as Buffer;
    const read = readJpeg(bytes);
    expect([read.width, read.height]).toEqual([20, 15]);
    expect(read.segments.filter((s) => s !== 'APP0')).toEqual([]);
  });

  it('offers each validated image as task evidence with production provenance, never as a screenshot', async () => {
    const ev = TaskEvidence.parse(
      (await w.dave.get(`/v1/tasks/${t.task.id}/evidence`, w.h).expect(200)).body,
    );
    for (const it of job.items) {
      expect(it.evidenceId).not.toBeNull();
      expect(ev.evidence.find((e) => e.id === it.evidenceId)).toMatchObject({
        evidenceType: 'artifact_production',
      });
    }
    const kinds = await w.db.su.query<{ kind: string; artifact_id: string }>(
      `SELECT a.kind, a.id AS artifact_id FROM artifact_production_outputs o
         JOIN artifacts a ON a.id = o.artifact_id WHERE o.job_id = $1`,
      [job.id],
    );
    expect(kinds.rows.map((r) => r.kind)).toEqual(['production_image', 'production_image']);
    for (const r of kinds.rows) await w.dave.get(`/v1/artifacts/${r.artifact_id}`, w.h).expect(404);
    const state = await w.db.su.query<{ state: string }>(`SELECT state FROM tasks WHERE id = $1`, [
      t.task.id,
    ]);
    expect(state.rows[0]!.state).toBe('in_review');
  });

  it('records an independent viewer receipt bound to one delivered digest', async () => {
    const it0 = job.items[0]!;
    const receipt = (observed: { format: string; width: number; height: number }) => ({
      outputId: it0.output!.id,
      outputSha256: it0.output!.sha256,
      reader: { name: 'aicos-test-png-reader', version: '1' },
      operation: 'open_render',
      observed,
      losses: [],
    });
    const url = `${base(t.task.id)}/${job.id}/reader-receipts`;
    const wrong = ImageProduction.parse(
      (await w.dave.post(url, receipt({ format: 'png', width: 31, height: 24 }), w.h).expect(201))
        .body,
    );
    expect(wrong.items[0]!.readerReceipts[0]).toMatchObject({ outcome: 'failed' });
    expect(wrong.items[0]!.readerReceipts[0]!.mismatches[0]).toMatch(/31×24/);
    expect(wrong.items[0]!.independentlyAccepted).toBe(false);
    const ok = ImageProduction.parse(
      (await w.dave.post(url, receipt({ format: 'png', width: 32, height: 24 }), w.h).expect(201))
        .body,
    );
    expect(ok.items[0]!.independentlyAccepted).toBe(true);
    expect(ok.items[1]!.independentlyAccepted).toBe(false);
    expect(ok.independentlyAccepted).toBe(false);
    const other = await w.dave
      .post(
        url,
        {
          ...receipt({ format: 'png', width: 32, height: 24 }),
          outputSha256: job.items[1]!.output!.sha256,
        },
        w.h,
      )
      .expect(409);
    expect(other.body.code).toBe('artifact_production_inactive');
  });

  it('replays a confirm by key and refuses a reused key with another request', async () => {
    const p = await imagePreview(w, w.alice, t.task.id, body());
    const key = crypto.randomUUID();
    const first = await imageConfirm(w, w.alice, t.task.id, body(), p.previewSha256, key).expect(
      201,
    );
    const again = await imageConfirm(w, w.alice, t.task.id, body(), p.previewSha256, key).expect(
      200,
    );
    expect(again.body.id).toBe(first.body.id);
    const other = imageRequest(w, t.version, [gradient.evidenceId], {
      output: { format: 'jpeg', quality: 70 },
    });
    const p2 = await imagePreview(w, w.alice, t.task.id, other);
    await imageConfirm(w, w.alice, t.task.id, other, p2.previewSha256, key).expect(422);
  });

  it('refuses a stale preview, an old task version and a stale mask', async () => {
    const p = await imagePreview(w, w.alice, t.task.id, body());
    const changed = imageRequest(w, t.version, [gradient.evidenceId, photo.evidenceId], {
      process: { crop, resize: { width: 16, height: 16, fit: 'exact' } },
    });
    const res = await imageConfirm(w, w.alice, t.task.id, changed, p.previewSha256).expect(412);
    expect(res.body.code).toBe('artifact_production_preview_stale');
    const old = imageRequest(w, t.version - 1, [gradient.evidenceId]);
    expect((await w.alice.post(`${base(t.task.id)}/preview`, old, w.h).expect(412)).body.code).toBe(
      'artifact_production_preview_stale',
    );
    const source = await imageEvidence(w, t.run.id, fixture('edit-source.png'));
    const mask = await imageEvidence(w, t.run.id, fixture('edit-mask.png'));
    const staleMask = imageRequest(
      w,
      t.version - 1,
      [source.evidenceId, mask.evidenceId],
      modelSpec('edit', 2),
    );
    expect(
      (await w.alice.post(`${base(t.task.id)}/preview`, staleMask, w.h).expect(412)).body.code,
    ).toBe('artifact_production_preview_stale');
  });
});

describe('honest refusals', () => {
  it('refuses generation, a masked edit and recognition: no job, no image, no text, no charge', async () => {
    const before = await jobs();
    const source = await imageEvidence(w, t.run.id, fixture('edit-source.png'));
    const mask = await imageEvidence(w, t.run.id, fixture('edit-mask.png'));
    const sample = await imageEvidence(w, t.run.id, fixture('recognition-invoice-42.png'));
    expect(LABELS['recognition-invoice-42.png']).toBe('INVOICE 42');
    const cases = [
      ['generate', [source.evidenceId], 'image_generation_unavailable'],
      ['edit', [source.evidenceId, mask.evidenceId], 'image_edit_unavailable'],
      ['recognize', [sample.evidenceId], 'image_recognition_unavailable'],
    ] as const;
    for (const [op, ids, code] of cases) {
      const r = await w.alice
        .post(
          `${base(t.task.id)}/preview`,
          imageRequest(w, t.version, [...ids], modelSpec(op, ids.length)),
          w.h,
        )
        .expect(409);
      expect(r.body.code).toBe('artifact_production_route_unqualified');
      expect(r.body.errors).toEqual([{ path: '(reason)', message: code }]);
      expect(JSON.stringify(r.body)).not.toContain('INVOICE');
      // Confirming is refused the same way: nothing is reserved or recorded.
      await imageConfirm(
        w,
        w.alice,
        t.task.id,
        imageRequest(w, t.version, [...ids], modelSpec(op, ids.length)),
        `sha256:${'c'.repeat(64)}`,
      ).expect(409);
    }
    expect(await jobs()).toBe(before);
  });

  it('requires consent for every input sent to a model', async () => {
    const spec = { ...modelSpec('recognize', 1), consent: [] };
    const r = await w.alice
      .post(
        `${base(t.task.id)}/preview`,
        imageRequest(w, t.version, [gradient.evidenceId], spec),
        w.h,
      )
      .expect(400);
    expect(r.body.errors.map((e: { path: string }) => e.path)).toContain('image.consent');
  });

  it('refuses an oversized decode, an unapplied EXIF rotation and a crop outside the image', async () => {
    const bomb = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200002328000023280802000000' +
        '00000000' +
        '0000000049454e44ae426082',
      'hex',
    );
    // Recompute the IHDR CRC so only the declared size is the problem.
    const crc = (b: Buffer) => {
      let c = ~0;
      for (const x of b) {
        c ^= x;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      return ~c >>> 0;
    };
    bomb.writeUInt32BE(crc(bomb.subarray(12, 29)), 29);
    const big = await imageEvidence(w, t.run.id, bomb);
    const rotated = await imageEvidence(w, t.run.id, fixture('rotated-exif.jpg'));
    const r1 = await w.alice
      .post(`${base(t.task.id)}/preview`, imageRequest(w, t.version, [big.evidenceId]), w.h)
      .expect(409);
    expect(r1.body).toMatchObject({ code: 'artifact_production_unavailable' });
    expect(r1.body.errors[0].message).toBe('exceeds_limits');
    const r2 = await w.alice
      .post(`${base(t.task.id)}/preview`, imageRequest(w, t.version, [rotated.evidenceId]), w.h)
      .expect(409);
    expect(r2.body.errors[0].message).toBe('unsupported_input');
    const r3 = await w.alice
      .post(
        `${base(t.task.id)}/preview`,
        imageRequest(w, t.version, [gradient.evidenceId], {
          process: { crop: { x: 60, y: 0, width: 10, height: 10 }, resize: null },
        }),
        w.h,
      )
      .expect(409);
    expect(r3.body.errors[0].message).toBe('invalid_crop');
    const text = await inputEvidence(w, t.run.id, Buffer.from(ORDERS));
    const r4 = await w.alice
      .post(`${base(t.task.id)}/preview`, imageRequest(w, t.version, [text.evidenceId]), w.h)
      .expect(409);
    expect(r4.body.errors[0].message).toBe('unsupported_input');
  });

  it('refuses a private route rather than falling back to the platform', async () => {
    const r = await w.alice
      .post(
        `${base(t.task.id)}/preview`,
        imageRequest(w, t.version, [gradient.evidenceId], {}, { location: 'private_worker' }),
        w.h,
      )
      .expect(409);
    expect(r.body).toMatchObject({ code: 'artifact_production_route_unqualified' });
    expect(r.body.errors[0].message).toBe('private_route');
  });
});

describe('leases, recovery and stops', () => {
  it('recovers a lost worker with one fenced retry and the same bytes', async () => {
    const lost = await lostJob(w, job.id);
    const seen = ImageProduction.parse(
      (await w.dave.get(`${base(t.task.id)}/${lost}`, w.h).expect(200)).body,
    );
    expect(seen.state).toBe('worker_lost');
    expect(seen.items.map((i) => i.state)).toEqual(['pending', 'pending']);
    const [a, b] = await Promise.all([
      w.alice.post(`${base(t.task.id)}/${lost}/attempts`, {}, w.h),
      w.alice.post(`${base(t.task.id)}/${lost}/attempts`, {}, w.h),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const done = ImageProduction.parse(
      (await w.dave.get(`${base(t.task.id)}/${lost}`, w.h).expect(200)).body,
    );
    expect(done.state).toBe('validated');
    expect(done.attempts.map((x) => x.outcome)).toEqual(['lost', 'completed']);
    expect(done.items.map((i) => i.output!.sha256)).toEqual(job.items.map((i) => i.output!.sha256));
  });

  it('keeps nothing when the task is cancelled before a batch runs', async () => {
    const c = await reviewed(w, 'Cancelled imagery');
    const src = await imageEvidence(w, c.run.id, fixture('known-gradient.png'));
    const { job: done } = await produceImages(
      w,
      w.alice,
      c.task.id,
      imageRequest(w, c.version, [src.evidenceId]),
    );
    const lost = await lostJob(w, done.id);
    for (const to of ['ready', 'cancelled'])
      await w.db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [c.task.id, to]);
    await w.alice.post(`${base(c.task.id)}/${lost}/attempts`, {}, w.h).expect(409);
    const stopped = ImageProduction.parse(
      (await w.dave.get(`${base(c.task.id)}/${lost}`, w.h).expect(200)).body,
    );
    expect(stopped).toMatchObject({
      state: 'production_failed',
      failure: { reason: 'task_closed' },
    });
    expect(stopped.items.map((i) => [i.state, i.output])).toEqual([['not_produced', null]]);
  });
});

describe('beside legacy workbooks', () => {
  it('lists XLSX and image jobs together and keeps the legacy download URL', async () => {
    const csv = await inputEvidence(w, t.run.id, Buffer.from(ORDERS));
    const { job: wb } = await produce(w, w.alice, t.task.id, request(w, t.version, csv.evidenceId));
    expect(wb.state).toBe('validated');
    const list = ProductionJobList.parse((await w.dave.get(base(t.task.id), w.h).expect(200)).body);
    const formats = new Set(list.items.map((j) => j.format));
    expect(formats).toEqual(new Set(['xlsx', 'image']));
    ArtifactProduction.parse(
      (await w.dave.get(`${base(t.task.id)}/${wb.id}`, w.h).expect(200)).body,
    );
    await download(w, w.dave, t.task.id, wb.id, 'workbook').expect(200);
    // The legacy single-role URL serves no image; images are addressed by output id.
    await w.dave.get(`${base(t.task.id)}/${job.id}/outputs/image`, w.h).expect(404);
    await w.dave
      .get(`${base(t.task.id)}/${wb.id}/outputs/image/${job.items[0]!.output!.id}`, w.h)
      .expect(404);
  });
});
