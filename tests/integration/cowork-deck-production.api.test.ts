import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  ArtifactProduction,
  DeckProduction,
  ProductionJobList,
  TaskEvidence,
} from '@aicos/contracts';
import { previewWorld, reviewed, sha, type PreviewWorld } from '../support/criterion-preview.js';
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
  deckInputs,
  deckPreview,
  deckRequest,
  faithfulEdit,
  MORPH,
  PITCH,
  produceDeck,
} from '../support/deck-production.js';

/**
 * Cowork 23d (ADR-0238 addendum): produce editable decks on the shared production job and
 * qualify each feature on its own. Real PostgreSQL under app_runtime, the native API and real
 * Keycloak principals; inputs are stored as a worker stores run artifacts. The pitch deck and its
 * order are validated and checked by an independent reader (Python's zipfile + xml.etree, which
 * shares no code with the producer or validator); Morph is structurally validated and its playback
 * stays "not run" until a reader that can play it records a receipt; 3D is refused.
 */
type Job = z.infer<typeof DeckProduction>;
let w: PreviewWorld;
let t: Awaited<ReturnType<typeof reviewed>>;
let ins: Awaited<ReturnType<typeof deckInputs>>;
let body: ReturnType<typeof deckRequest>;
let job: Job;
let morphJob: Job;
beforeAll(async () => {
  w = await previewWorld('deck-production');
  t = await reviewed(w, 'Seed pitch deck');
  ins = await deckInputs(w, t.run.id);
  body = deckRequest(w, t.version, [ins.note, ins.image], PITCH);
}, 120_000);
afterAll(async () => {
  await w?.api.close();
  await w?.db.drop();
});

const receipts = (task: string, job: string) => `${base(task)}/${job}/reader-receipts`;
const deckOf = (j: Job) => j.outputs.find((o) => o.role === 'deck')!;
const feature = (j: Job, f: string) => j.qualification.find((q) => q.feature === f)!;

const hasPython = (() => {
  try {
    execFileSync('python3', ['--version']);
    return true;
  } catch {
    return false;
  }
})();

describe('a pitch deck', () => {
  it('previews the outline, inputs, checks and each feature before anything runs', async () => {
    const p = await deckPreview(w, w.alice, t.task.id, body);
    expect(p).toMatchObject({
      format: 'pptx',
      profile: 'pitch',
      location: 'platform_network_denied',
    });
    expect(p.outline.map((s) => s.key)).toEqual(PITCH.slides.map((s) => s.key));
    expect(p.outline[3]).toMatchObject({ chart: 'column', source: 0 });
    expect(p.inputs[1]!.image).toEqual({ format: 'png', width: 16, height: 9 });
    expect(p.inputs[0]!.image).toBeNull();
    expect(
      Object.fromEntries(p.features.map((f) => [f.feature, [f.requested, f.availability]])),
    ).toEqual({
      editable_deck: [true, 'qualified'],
      pitch_order: [true, 'qualified'],
      morph: [false, 'structure_only'],
      model3d: [false, 'unsupported'],
    });
    expect(p.checks.map((c) => c.id)).toContain('pitch_order');
    expect(p.checks.map((c) => c.id)).not.toContain('transitions');
    expect((await deckPreview(w, w.alice, t.task.id, body)).previewSha256).toBe(p.previewSha256);
    const list = ProductionJobList.parse(
      (await w.alice.get(base(t.task.id), w.h).expect(200)).body,
    );
    expect(list.items).toHaveLength(0);
  });

  it('produces a validated deck offered as evidence without accepting the task', async () => {
    ({ job } = await produceDeck(w, w.alice, t.task.id, body));
    expect(job.state).toBe('validated');
    expect(job.attempts[0]).toMatchObject({
      attempt: 1,
      inputsRehashed: true,
      outcome: 'completed',
    });
    expect(job.validation!.checks.every((c) => c.outcome === 'passed')).toBe(true);
    expect(job.summary).toMatchObject({ slides: 7, charts: 1, images: 1, transitions: 0 });
    expect(feature(job, 'editable_deck')).toMatchObject({
      validator: 'passed',
      reader: { status: 'not_run', reader: null },
    });
    expect(feature(job, 'pitch_order').validator).toBe('passed');
    expect(job.independentlyAccepted).toBe(false);
    const ev = TaskEvidence.parse(
      (await w.dave.get(`/v1/tasks/${t.task.id}/evidence`, w.h).expect(200)).body,
    );
    expect(ev.evidence.find((e) => e.id === job.evidenceId)).toMatchObject({
      evidenceType: 'artifact_production',
    });
    const task = await w.db.su.query<{ state: string }>(`SELECT state FROM tasks WHERE id = $1`, [
      t.task.id,
    ]);
    expect(task.rows[0]!.state).toBe('in_review');
  });

  it('delivers digest-checked bytes as an attachment, never through the raw artifact URL', async () => {
    const res = await download(w, w.dave, t.task.id, job.id, 'deck').expect(200);
    expect(res.headers['content-type']).toContain('presentationml.presentation');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="deck-.*\.pptx"/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(sha(res.body as Buffer)).toBe(deckOf(job).sha256);
    const ids = await w.db.su.query<{ artifact_id: string; kind: string }>(
      `SELECT o.artifact_id, a.kind FROM artifact_production_outputs o
         JOIN artifacts a ON a.id = o.artifact_id WHERE o.job_id = $1`,
      [job.id],
    );
    expect(ids.rows.map((r) => r.kind)).toEqual(['deck']);
    for (const r of ids.rows) await w.dave.get(`/v1/artifacts/${r.artifact_id}`, w.h).expect(404);
  });

  it('compares an edit/reopen receipt with the delivered deck', async () => {
    const out = deckOf(job);
    const none = Object.fromEntries(PITCH.slides.map((s) => [s.key, 'none']));
    const good = faithfulEdit(PITCH, 'solution', 'box', 'One shared plan', none);
    const post = (observation: unknown, losses: string[] = []) =>
      w.dave.post(
        receipts(t.task.id, job.id),
        {
          outputSha256: out.sha256,
          reader: { name: 'test reader', version: '1' },
          operation: 'edit_reopen',
          observation,
          losses,
        },
        w.h,
      );
    const reordered = {
      ...good,
      afterReopen: { ...good.afterReopen, slideOrder: [...good.afterReopen.slideOrder].reverse() },
    };
    const bad = DeckProduction.parse((await post(reordered).expect(201)).body);
    expect(bad.readerReceipts[0]).toMatchObject({ outcome: 'failed', operation: 'edit_reopen' });
    expect(bad.readerReceipts[0]!.mismatches.join(' ')).toContain('after the edit and reopen');
    expect(bad.independentlyAccepted).toBe(false);
    const lossy = DeckProduction.parse(
      (await post(good, ['chart became a picture']).expect(201)).body,
    );
    expect(lossy.readerReceipts.at(-1)!.outcome).toBe('failed');
    const ok = DeckProduction.parse((await post(good).expect(201)).body);
    expect(ok.readerReceipts.at(-1)).toMatchObject({ outcome: 'passed', mismatches: [] });
    expect(feature(ok, 'editable_deck').reader).toMatchObject({ status: 'observed' });
    expect(ok.independentlyAccepted).toBe(true);
    // An edit of an object the deck does not have, and a receipt for other bytes, are refused.
    const missing = await post(faithfulEdit(PITCH, 'solution', 'nothing', 'x', none)).expect(400);
    expect(missing.body.errors[0].path).toBe('observation.edit');
    const other = await w.dave
      .post(
        receipts(t.task.id, job.id),
        {
          outputSha256: `sha256:${'0'.repeat(64)}`,
          reader: { name: 'test reader', version: '1' },
          operation: 'edit_reopen',
          observation: good,
          losses: [],
        },
        w.h,
      )
      .expect(409);
    expect(other.body.code).toBe('artifact_production_inactive');
  });

  it.skipIf(!hasPython)(
    'is opened, edited, saved and reopened by an independent reader',
    async () => {
      const res = await download(w, w.dave, t.task.id, job.id, 'deck').expect(200);
      const file = join(mkdtempSync(join(tmpdir(), 'aicos-pptx-')), 'pitch.pptx');
      writeFileSync(file, res.body as Buffer);
      const out = JSON.parse(
        execFileSync('python3', [
          'scripts/independent-deck-reader.py',
          file,
          'market',
          'title',
          'Market, 2026',
        ]).toString(),
      );
      expect(out.observation.slideOrder).toEqual(PITCH.slides.map((s) => s.key));
      const r = DeckProduction.parse(
        (
          await w.dave
            .post(
              receipts(t.task.id, job.id),
              {
                outputSha256: deckOf(job).sha256,
                reader: out.reader,
                operation: 'edit_reopen',
                observation: out.observation,
                losses: [],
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

describe('Morph', () => {
  it('writes and validates the transition, and leaves playback not run', async () => {
    ({ job: morphJob } = await produceDeck(
      w,
      w.alice,
      t.task.id,
      deckRequest(w, t.version, [ins.note], MORPH),
    ));
    expect(morphJob.state).toBe('validated');
    expect(morphJob.validation!.checks.find((c) => c.id === 'transitions')!.outcome).toBe('passed');
    expect(feature(morphJob, 'morph')).toMatchObject({
      requested: true,
      availability: 'structure_only',
      validator: 'passed',
      reader: { status: 'not_run', reader: null },
    });
  });

  it.skipIf(!hasPython)(
    'keeps the Morph transition through an independent edit and reopen',
    async () => {
      const res = await download(w, w.dave, t.task.id, morphJob.id, 'deck').expect(200);
      const file = join(mkdtempSync(join(tmpdir(), 'aicos-pptx-')), 'morph.pptx');
      writeFileSync(file, res.body as Buffer);
      const out = JSON.parse(
        execFileSync('python3', [
          'scripts/independent-deck-reader.py',
          file,
          'zoom',
          'plan',
          'Plan v2',
        ]).toString(),
      );
      expect(out.observation.afterReopen.transitions).toEqual({ intro: 'none', zoom: 'morph' });
    },
  );

  it('needs a passed playback receipt, and refuses a flattened Morph', async () => {
    const out = deckOf(morphJob);
    const post = (operation: string, observation: unknown) =>
      w.dave.post(
        receipts(t.task.id, morphJob.id),
        {
          outputSha256: out.sha256,
          reader: { name: 'test reader', version: '1' },
          operation,
          observation,
          losses: [],
        },
        w.h,
      );
    const flat = DeckProduction.parse(
      (
        await post(
          'edit_reopen',
          faithfulEdit(MORPH, 'zoom', 'plan', 'Plan v2', { intro: 'none', zoom: 'fade' }),
        ).expect(201)
      ).body,
    );
    expect(flat.readerReceipts.at(-1)!.mismatches.join(' ')).toContain(
      'flattened the Morph transition',
    );
    const kept = DeckProduction.parse(
      (
        await post(
          'edit_reopen',
          faithfulEdit(MORPH, 'zoom', 'plan', 'Plan v2', { intro: 'none', zoom: 'morph' }),
        ).expect(201)
      ).body,
    );
    expect(kept.readerReceipts.at(-1)!.outcome).toBe('passed');
    // Edit/reopen alone does not qualify Morph: playback is still not observed.
    expect(kept.independentlyAccepted).toBe(false);
    const missed = DeckProduction.parse(
      (
        await post('open_render', { presentationMode: true, morphPlayed: { zoom: false } }).expect(
          201,
        )
      ).body,
    );
    expect(feature(missed, 'morph').reader).toMatchObject({ status: 'failed' });
    expect(missed.independentlyAccepted).toBe(false);
    const played = DeckProduction.parse(
      (
        await post('open_render', { presentationMode: true, morphPlayed: { zoom: true } }).expect(
          201,
        )
      ).body,
    );
    expect(feature(played, 'morph').reader).toMatchObject({
      status: 'observed',
      reader: { name: 'test reader', version: '1' },
    });
    expect(played.independentlyAccepted).toBe(true);
  });

  it('refuses a Morph without a shared object and a Morph outside the Morph profile', async () => {
    const lone = {
      ...MORPH,
      slides: [MORPH.slides[0], { ...MORPH.slides[1], shapes: [] }],
    };
    const r = await w.alice
      .post(`${base(t.task.id)}/preview`, deckRequest(w, t.version, [ins.note], lone), w.h)
      .expect(400);
    expect(r.body.errors.map((e: { path: string }) => e.path)).toContain(
      'deck.slides.1.transition',
    );
    await w.alice
      .post(
        `${base(t.task.id)}/preview`,
        deckRequest(w, t.version, [ins.note], { ...MORPH, profile: 'presentation' }),
        w.h,
      )
      .expect(400);
  });
});

describe('refusals and recovery', () => {
  it('refuses 3D before anything is queued', async () => {
    const before = ProductionJobList.parse(
      (await w.alice.get(base(t.task.id), w.h).expect(200)).body,
    );
    const threeD = {
      ...MORPH,
      profile: 'morph_3d',
      slides: [MORPH.slides[0], { ...MORPH.slides[1], model3d: { input: 0, alt: 'Model' } }],
    };
    const r = await w.alice
      .post(`${base(t.task.id)}/preview`, deckRequest(w, t.version, [ins.note], threeD), w.h)
      .expect(409);
    expect(r.body.code).toBe('artifact_production_route_unqualified');
    expect(r.body.detail).toContain('3D objects are not supported');
    const after = ProductionJobList.parse(
      (await w.alice.get(base(t.task.id), w.h).expect(200)).body,
    );
    expect(after.items).toHaveLength(before.items.length);
  });

  it('refuses an input over the limit and a non-image placed as an image', async () => {
    const big = await w.alice
      .post(
        `${base(t.task.id)}/preview`,
        deckRequest(w, t.version, [ins.note, ins.image], PITCH, { limits: { maxInputBytes: 20 } }),
        w.h,
      )
      .expect(409);
    expect(big.body.errors[0].message).toBe('exceeds_limits');
    const swapped = deckRequest(w, t.version, [ins.image, ins.note], PITCH);
    const r = await w.alice.post(`${base(t.task.id)}/preview`, swapped, w.h).expect(409);
    expect(r.body.errors[0].message).toBe('unsupported_input');
  });

  it('replays a confirm by key, refuses a reused key and a stale preview', async () => {
    const p = await deckPreview(w, w.alice, t.task.id, body);
    const key = 'deck-replay-0001';
    const post = (b: Record<string, unknown>, digest: string) =>
      w.alice.post(
        base(t.task.id),
        { ...b, previewSha256: digest },
        { ...w.h, 'Idempotency-Key': key },
      );
    const [a, b] = await Promise.all([post(body, p.previewSha256), post(body, p.previewSha256)]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.id).toBe(b.body.id);
    const other = { ...body, deck: { ...PITCH, title: 'Another title' } };
    const p2 = await deckPreview(w, w.alice, t.task.id, other);
    await post(other, p2.previewSha256).expect(422);
    const stale = await w.alice
      .post(
        base(t.task.id),
        { ...other, previewSha256: p.previewSha256 },
        { ...w.h, 'Idempotency-Key': 'deck-stale-0001' },
      )
      .expect(412);
    expect(stale.body.code).toBe('artifact_production_preview_stale');
  });

  it('recovers a lost worker with one fenced retry and identical bytes', async () => {
    const lost = await lostJob(w, job.id);
    const seen = DeckProduction.parse(
      (await w.dave.get(`${base(t.task.id)}/${lost}`, w.h).expect(200)).body,
    );
    expect(seen).toMatchObject({ state: 'worker_lost', attempt: 1, outputs: [] });
    const [a, b] = await Promise.all([
      w.alice.post(`${base(t.task.id)}/${lost}/attempts`, {}, w.h),
      w.alice.post(`${base(t.task.id)}/${lost}/attempts`, {}, w.h),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const done = DeckProduction.parse(
      (await w.dave.get(`${base(t.task.id)}/${lost}`, w.h).expect(200)).body,
    );
    expect(done).toMatchObject({ state: 'validated', attempt: 2 });
    expect(done.attempts.map((x) => x.outcome)).toEqual(['lost', 'completed']);
    expect(deckOf(done).sha256).toBe(deckOf(job).sha256);
  });

  it('leaves workbook production unchanged beside decks on the same task', async () => {
    const orders = await inputEvidence(w, t.run.id, Buffer.from(ORDERS));
    const { job: wb } = await produce(
      w,
      w.alice,
      t.task.id,
      request(w, t.version, orders.evidenceId),
    );
    expect(wb.state).toBe('validated');
    const list = ProductionJobList.parse(
      (await w.alice.get(base(t.task.id), w.h).expect(200)).body,
    );
    const formats = new Set(list.items.map((j) => j.format));
    expect(formats).toEqual(new Set(['pptx', 'xlsx']));
    ArtifactProduction.parse(
      (await w.alice.get(`${base(t.task.id)}/${wb.id}`, w.h).expect(200)).body,
    );
  });
});
