import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { DeckProduction } from '@aicos/contracts';
import { asRuntime } from '../support/db.js';
import {
  memberVersion,
  previewWorld,
  reviewed,
  type PreviewWorld,
} from '../support/criterion-preview.js';
import { base, download } from '../support/artifact-production.js';
import {
  deckInputs,
  deckPreview,
  deckRequest,
  faithfulEdit,
  PITCH,
  produceDeck,
} from '../support/deck-production.js';

/**
 * Cowork 23d security (ADR-0238 addendum): a deck is previewed, confirmed, retried, downloaded
 * and receipted only by a caller who may do so in this tenant now, through the task it belongs
 * to. Another tenant sees nothing; auditors read but never produce or receipt; a suspended member
 * loses everything until reinstated; mismatched ids and another task's evidence fail; authority
 * never comes from the body; the raw artifact URL never serves a deck.
 */
let w: PreviewWorld;
let a: Awaited<ReturnType<typeof reviewed>>;
let b: Awaited<ReturnType<typeof reviewed>>;
let body: ReturnType<typeof deckRequest>;
let job: z.infer<typeof DeckProduction>;
beforeAll(async () => {
  w = await previewWorld('deck-production-sec');
  a = await reviewed(w, 'Deck A');
  b = await reviewed(w, 'Deck B');
  const ins = await deckInputs(w, a.run.id);
  body = deckRequest(w, a.version, [ins.note, ins.image], PITCH);
  ({ job } = await produceDeck(w, w.alice, a.task.id, body));
  expect(job.state).toBe('validated');
}, 120_000);
afterAll(async () => {
  await w?.api.close();
  await w?.db.drop();
});

const paths = () => [
  `${base(a.task.id)}`,
  `${base(a.task.id)}/${job.id}`,
  `${base(a.task.id)}/${job.id}/outputs/deck`,
];
const receipt = () => ({
  outputSha256: job.outputs[0]!.sha256,
  reader: { name: 'x', version: '1' },
  operation: 'edit_reopen',
  observation: faithfulEdit(PITCH, 'cover', 'title', 'New', {}),
  losses: [],
});

describe('deck production authority', () => {
  it('requires a session and a tenant', async () => {
    for (const p of paths()) {
      expect((await w.api.anon.get(p, w.h)).status).toBe(401);
      expect((await w.dave.get(p)).status).toBeGreaterThanOrEqual(400);
    }
    expect((await w.api.anon.post(`${base(a.task.id)}/preview`, body, w.h)).status).toBe(401);
    expect(
      (await w.api.anon.post(`${base(a.task.id)}/${job.id}/reader-receipts`, receipt(), w.h))
        .status,
    ).toBe(401);
  });

  it('hides decks from another tenant, whatever tenant header it sends', async () => {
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
    await download(w, w.carol, a.task.id, job.id, 'deck').expect(200);
    await w.carol.post(`${base(a.task.id)}/preview`, body, w.h).expect(403);
    const p = await deckPreview(w, w.alice, a.task.id, body);
    await w.carol
      .post(
        base(a.task.id),
        { ...body, previewSha256: p.previewSha256 },
        { ...w.h, 'Idempotency-Key': randomUUID() },
      )
      .expect(403);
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

  it('refuses mismatched task and job ids, another task’s evidence and body authority', async () => {
    await w.alice.get(`${base(b.task.id)}/${job.id}`, w.h).expect(404);
    await download(w, w.alice, b.task.id, job.id, 'deck').expect(404);
    await w.alice.post(`${base(b.task.id)}/${job.id}/attempts`, {}, w.h).expect(404);
    expect([400, 404]).toContain(
      (await w.alice.post(`${base(b.task.id)}/${job.id}/reader-receipts`, receipt(), w.h)).status,
    );
    await w.alice.get(`${base(a.task.id)}/${randomUUID()}`, w.h).expect(404);
    // A deck job has no workbook output.
    expect([400, 404]).toContain(
      (await w.alice.get(`${base(a.task.id)}/${job.id}/outputs/workbook`, w.h)).status,
    );
    const cross = deckRequest(
      w,
      b.version,
      body.inputs.map((i) => i.evidenceId),
      PITCH,
    );
    expect([403, 404, 409]).toContain(
      (await w.alice.post(`${base(b.task.id)}/preview`, cross, w.h)).status,
    );
    await w.alice
      .post(`${base(a.task.id)}/preview`, { ...body, tenantId: w.other }, w.h)
      .expect(400);
    await w.alice
      .post(`${base(a.task.id)}/preview`, { ...body, companyId: randomUUID() }, w.h)
      .expect(400);
  });

  it('never serves a deck through the raw artifact URL', async () => {
    const rows = await w.db.su.query<{ artifact_id: string }>(
      `SELECT artifact_id FROM artifact_production_outputs WHERE job_id = $1`,
      [job.id],
    );
    expect(rows.rows).toHaveLength(1);
    for (const r of rows.rows) await w.alice.get(`/v1/artifacts/${r.artifact_id}`, w.h).expect(404);
  });
});
