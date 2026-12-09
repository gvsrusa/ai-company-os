import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { FeedbackOverview, FeedbackPreview, FeedbackReport } from '@aicos/contracts';
import { PNG, feedbackWorld, type FeedbackWorld } from '../support/feedback.js';
import { sha256 } from '../support/support-intake-stand-in.js';

/**
 * Cowork 27 (ADR-0239) against the real API, PostgreSQL under app_runtime and real Keycloak
 * principals. No real support destination exists: every send goes to a loopback stand-in that
 * records the exact bytes it received and answers each acceptance with an HMAC signature.
 */
let w: FeedbackWorld;
const SECRET = ['sk', 'live', '4eC39HqLyjWDarjtT1zdp7dcSENTINEL'].join('_');
const FOREIGN = randomUUID();

beforeAll(async () => {
  w = await feedbackWorld('fb-int');
}, 240_000);
afterAll(async () => {
  await w?.close();
});

const read = async (id: string) =>
  FeedbackReport.parse((await w.alice.get(`/v1/feedback/reports/${id}`, w.h).expect(200)).body);
const reconcile = async (r: FeedbackReport, attemptId: string) =>
  FeedbackReport.parse(
    (await w.alice.post(`/v1/feedback/reports/${r.id}/reconcile`, { attemptId }, w.h).expect(200))
      .body,
  );
/** Draft → preview → submit; the report as the submission answered it. */
const send = async (body = {}) => {
  const r = await w.draft(w.alice, body);
  const p = await w.preview(w.alice, r);
  const res = await w.submit(w.alice, r, p).expect(201);
  return { r, p, sent: FeedbackReport.parse(res.body) };
};

describe('review exactly what support receives', () => {
  it('redacts secrets and foreign identifiers, lets the person remove diagnostics, and sends exactly the reviewed bytes', async () => {
    const r = await w.draft(w.alice, {
      module: 'tasks',
      description: `Saving failed. My key was ${SECRET} and password=hunter2 under /Users/alice/work.`,
      contact: 'alice@alpha.test',
      diagnostics: [
        { key: 'error_code', value: 'feedback_review_stale' },
        { key: 'http_status', value: '409' },
        { key: 'build_id', value: SECRET },
        { key: 'route', value: `/t/${FOREIGN}/c/${FOREIGN}/cowork` },
        { key: 'occurred_at', value: new Date().toISOString() },
      ],
    });
    expect(r.description).not.toContain(SECRET);
    expect(r.description).not.toContain('hunter2');
    expect(r.description).not.toContain('/Users/alice');
    expect(r.redactions).toEqual({
      removed: [
        { key: 'build_id', reason: 'credential_like' },
        { key: 'route', reason: 'identifier' },
      ],
      descriptionRedactions: 3,
    });
    expect(r.diagnostics.map((d) => d.key)).toEqual(['error_code', 'http_status', 'occurred_at']);
    // Nothing removed is stored anywhere, not even in the redaction summary.
    const rows = await w.q('SELECT row_to_json(r)::text AS j FROM feedback_reports r WHERE id=$1', [
      r.id,
    ]);
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    expect(JSON.stringify(rows)).not.toContain(FOREIGN);

    // The person removes one diagnostic and attaches a screenshot: two new revisions.
    const edited = FeedbackReport.parse(
      (
        await w.alice
          .patch(
            `/v1/feedback/reports/${r.id}`,
            { expectedRevision: r.revision, diagnostics: r.diagnostics.slice(0, 2) },
            w.h,
          )
          .expect(200)
      ).body,
    );
    expect(edited.revision).toBe(r.revision + 1);
    expect(edited.redactions.removed).toHaveLength(0);
    const shot = FeedbackReport.parse(
      (
        await w.alice
          .put(
            `/v1/feedback/reports/${r.id}/screenshot`,
            {
              expectedRevision: edited.revision,
              contentType: 'image/png',
              dataBase64: PNG.toString('base64'),
            },
            w.h,
          )
          .expect(200)
      ).body,
    );
    expect(shot.screenshot).toEqual({
      contentType: 'image/png',
      size: PNG.length,
      sha256: sha256(PNG),
    });
    const image = await w.alice
      .get(`/v1/feedback/reports/${r.id}/screenshot`, w.h)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(image.headers['content-type']).toBe('image/png');
    expect(image.headers['cache-control']).toBe('private, no-store');
    expect(Buffer.compare(image.body as Buffer, PNG)).toBe(0);

    const p = await w.preview(w.alice, shot);
    expect(p.canSubmit).toBe(true);
    expect(p.destination).toMatchObject({ label: 'Acme support', available: true, tokenRef: null });
    expect(p.payload).toEqual({
      format: 'aicos-support-report-v1',
      module: 'tasks',
      description: shot.description,
      contact: 'alice@alpha.test',
      diagnostics: shot.diagnostics,
      screenshot: shot.screenshot,
    });
    const before = w.intake.received.length;
    const sent = FeedbackReport.parse((await w.submit(w.alice, shot, p).expect(201)).body);

    const got = w.intake.received.slice(before);
    expect(got).toHaveLength(1);
    const raw = got[0]!.raw;
    expect(`sha256:${sha256(raw)}`).toBe(p.payloadDigest);
    expect(raw.length).toBe(p.byteLength);
    expect(got[0]!.authorization).toBe(`Bearer ${w.intake.token}`);
    expect(got[0]!.digestHeader).toBe(p.payloadDigest);
    const text = raw.toString('utf8');
    for (const sentinel of [SECRET, FOREIGN, 'hunter2', '/Users/alice', w.tenant, w.company])
      expect(text).not.toContain(sentinel);
    const body = JSON.parse(text) as Record<string, unknown> & {
      screenshot: { dataBase64: string };
    };
    expect(Buffer.compare(Buffer.from(body.screenshot.dataBase64, 'base64'), PNG)).toBe(0);
    const meta: Record<string, unknown> = { ...body.screenshot };
    delete meta.dataBase64;
    expect({ ...body, screenshot: meta }).toEqual(p.payload);

    // Delivered only with the signed acceptance; the report is now a content-free receipt.
    const attempt = sent.attempts[0]!;
    expect(sent.delivery).toBe('delivered');
    expect(attempt).toMatchObject({ state: 'delivered', payloadDigest: p.payloadDigest });
    expect(attempt.deliveryKey).toBe(got[0]!.key);
    expect(attempt.acceptanceId).toBe(w.intake.accepted.get(got[0]!.key)!.acceptanceId);
    expect(sent).toMatchObject({
      status: 'delivered',
      description: null,
      contact: null,
      diagnostics: [],
      screenshot: null,
    });
    expect(await w.q('SELECT 1 FROM feedback_screenshots WHERE report_id=$1', [r.id])).toEqual([]);
    expect(
      await w.q('SELECT payload FROM feedback_delivery_attempts WHERE report_id=$1', [r.id]),
    ).toEqual([{ payload: null }]);
    const overview = FeedbackOverview.parse(
      (await w.alice.get(`/v1/companies/${w.company}/feedback`, w.h).expect(200)).body,
    );
    expect(overview.reports.find((x) => x.id === r.id)).toMatchObject({
      delivery: 'delivered',
      acceptanceId: attempt.acceptanceId,
      excerpt: null,
    });
  });

  it('replaces and removes screenshots, deleting the old bytes, and refuses mismatched images', async () => {
    const r = await w.draft(w.alice);
    const put = (rev: number, contentType: string, bytes: Buffer) =>
      w.alice.put(
        `/v1/feedback/reports/${r.id}/screenshot`,
        { expectedRevision: rev, contentType, dataBase64: bytes.toString('base64') },
        w.h,
      );
    const one = FeedbackReport.parse((await put(1, 'image/png', PNG).expect(200)).body);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);
    const two = FeedbackReport.parse(
      (await put(one.revision, 'image/jpeg', jpeg).expect(200)).body,
    );
    expect(two.screenshot?.sha256).toBe(sha256(jpeg));
    const stored = await w.q<{ sha256: string }>(
      'SELECT sha256 FROM feedback_screenshots WHERE report_id=$1',
      [r.id],
    );
    expect(stored).toEqual([{ sha256: sha256(jpeg) }]);
    expect((await put(two.revision, 'image/png', jpeg).expect(400)).body.errors[0].path).toBe(
      'dataBase64',
    );
    await put(two.revision, 'image/png', Buffer.concat([PNG, Buffer.alloc(512 * 1024)])).expect(
      400,
    );
    await put(two.revision, 'image/svg+xml', Buffer.from('<svg/>')).expect(400);
    const removed = FeedbackReport.parse(
      (
        await w.alice
          .patch(
            `/v1/feedback/reports/${r.id}`,
            { expectedRevision: two.revision, screenshot: null },
            w.h,
          )
          .expect(200)
      ).body,
    );
    expect(removed.screenshot).toBeNull();
    expect(await w.q('SELECT 1 FROM feedback_screenshots WHERE report_id=$1', [r.id])).toEqual([]);
    await w.alice.get(`/v1/feedback/reports/${r.id}/screenshot`, w.h).expect(404);
  });

  it('discarding deletes the content and screenshot and keeps a content-free receipt', async () => {
    const r = await w.draft(w.alice, { contact: 'me@x.test' });
    const s = FeedbackReport.parse(
      (
        await w.alice
          .put(
            `/v1/feedback/reports/${r.id}/screenshot`,
            { expectedRevision: 1, contentType: 'image/png', dataBase64: PNG.toString('base64') },
            w.h,
          )
          .expect(200)
      ).body,
    );
    const d = FeedbackReport.parse(
      (
        await w.alice
          .post(`/v1/feedback/reports/${r.id}/discard`, { expectedRevision: s.revision }, w.h)
          .expect(200)
      ).body,
    );
    expect(d).toMatchObject({
      status: 'discarded',
      delivery: 'discarded',
      description: null,
      contact: null,
    });
    expect(await w.q('SELECT 1 FROM feedback_screenshots WHERE report_id=$1', [r.id])).toEqual([]);
    const again = await w.alice
      .patch(`/v1/feedback/reports/${r.id}`, { expectedRevision: d.revision, module: 'runs' }, w.h)
      .expect(409);
    expect(again.body.code).toBe('feedback_report_closed');
  });
});

describe('destination missing, changed or not qualified', () => {
  it('keeps the draft and its reason when the company has no destination', async () => {
    const r = await w.draft(w.alice, {}, w.bare);
    const p = await w.preview(w.alice, r);
    expect(p).toMatchObject({
      canSubmit: false,
      blockedBy: 'support_destination_missing',
      destination: null,
    });
    const res = await w.submit(w.alice, r, p).expect(409);
    expect(res.body.code).toBe('support_destination_missing');
    expect(await read(r.id)).toMatchObject({
      status: 'draft',
      delivery: 'draft',
      description: r.description,
      review: null,
    });
  });

  it('refuses a review bound to an older destination revision and sends nothing', async () => {
    const r = await w.draft(w.alice);
    const p = await w.preview(w.alice, r);
    const now = FeedbackOverview.parse(
      (await w.alice.get(`/v1/companies/${w.company}/feedback`, w.h).expect(200)).body,
    );
    await w.configure(w.alice, w.intake.url, now.destination!.revision);
    const before = w.intake.received.length;
    const res = await w.submit(w.alice, r, p).expect(409);
    expect(res.body.code).toBe('feedback_review_stale');
    expect(w.intake.received.length).toBe(before);
    expect((await read(r.id)).review?.current).toBe(false);
    // A fresh review of the new revision sends.
    const p2 = await w.preview(w.alice, r);
    expect(p2.destination!.revision).toBe(now.destination!.revision + 1);
    expect(FeedbackReport.parse((await w.submit(w.alice, r, p2).expect(201)).body).delivery).toBe(
      'delivered',
    );
  });

  it('refuses a stale report revision or an edited payload after review', async () => {
    const r = await w.draft(w.alice);
    const p = await w.preview(w.alice, r);
    const edited = FeedbackReport.parse(
      (
        await w.alice
          .patch(
            `/v1/feedback/reports/${r.id}`,
            { expectedRevision: r.revision, description: 'Changed.' },
            w.h,
          )
          .expect(200)
      ).body,
    );
    expect(edited.review).toBeNull();
    expect((await w.submit(w.alice, r, p).expect(412)).body.code).toBe('precondition_failed');
    const res = await w.submit(w.alice, edited, p).expect(409);
    expect(res.body.code).toBe('feedback_review_stale');
  });

  it('stores a non-loopback destination but never sends to it (not yet qualified)', async () => {
    const r = await w.draft(w.alice);
    const before = FeedbackOverview.parse(
      (await w.alice.get(`/v1/companies/${w.company}/feedback`, w.h).expect(200)).body,
    );
    const live = await w.configure(
      w.alice,
      'https://support.example.com/intake',
      before.destination!.revision,
    );
    expect(live.destination).toMatchObject({
      host: 'https://support.example.com',
      available: false,
    });
    const p = await w.preview(w.alice, r);
    expect(p).toMatchObject({ canSubmit: false, blockedBy: 'support_destination_unavailable' });
    const sends = w.intake.received.length;
    const res = await w.submit(w.alice, r, p).expect(409);
    expect(res.body.code).toBe('support_destination_unavailable');
    expect(w.intake.received.length).toBe(sends);
    expect((await read(r.id)).status).toBe('draft');
    await w.configure(w.alice, w.intake.url, live.destination!.revision);
  });

  it('records not sent when the intake cannot be reached, and keeps the draft', async () => {
    const before = FeedbackOverview.parse(
      (await w.alice.get(`/v1/companies/${w.company}/feedback`, w.h).expect(200)).body,
    );
    const closed = await w.configure(
      w.alice,
      'http://127.0.0.1:9/intake',
      before.destination!.revision,
    );
    const r = await w.draft(w.alice);
    const p = await w.preview(w.alice, r);
    const sent = FeedbackReport.parse((await w.submit(w.alice, r, p).expect(201)).body);
    expect(sent).toMatchObject({ status: 'draft', delivery: 'not_sent' });
    expect(sent.attempts[0]).toMatchObject({
      state: 'not_sent',
      reason: 'destination_unreachable',
    });
    expect(sent.description).toBe(r.description);
    await w.configure(w.alice, w.intake.url, closed.destination!.revision);
  });
});

describe('one confirmed send, reconciled to one acceptance', () => {
  it('a duplicate submit with the same key replays; another key is refused once delivered', async () => {
    const r = await w.draft(w.alice);
    const p = await w.preview(w.alice, r);
    const key = `fb-dup-${randomUUID()}`;
    const before = w.intake.received.length;
    const [a, b] = await Promise.all([w.submit(w.alice, r, p, key), w.submit(w.alice, r, p, key)]);
    expect([a.status, b.status].sort()).toEqual([201, 201]);
    expect(a.body).toEqual(b.body);
    expect(w.intake.received.length).toBe(before + 1);
    const res = await w.submit(w.alice, r, p).expect(409);
    expect(res.body.code).toBe('feedback_report_closed');
    // The same key with a different body is a key reuse.
    await w.alice
      .post(
        `/v1/feedback/reports/${r.id}/submit`,
        {
          expectedRevision: r.revision,
          payloadDigest: `sha256:${'0'.repeat(64)}`,
          destinationRevision: 1,
        },
        { ...w.h, 'Idempotency-Key': key },
      )
      .expect(422);
  });

  it('a bare HTTP success or a forged signature leaves delivery unconfirmed until reconciled', async () => {
    w.intake.next.push('bare');
    const { r, sent } = await send();
    expect(sent).toMatchObject({
      status: 'submitted',
      delivery: 'unknown',
      description: r.description,
    });
    expect(sent.attempts[0]).toMatchObject({
      state: 'unknown',
      reason: 'acceptance_unconfirmed',
      providerStatus: 200,
      acceptanceId: null,
      reconcilable: true,
    });
    // The draft cannot change or be sent again while the outcome is unknown.
    const again = await w.alice
      .patch(`/v1/feedback/reports/${r.id}`, { expectedRevision: r.revision, module: 'runs' }, w.h)
      .expect(409);
    expect(again.body.code).toBe('feedback_already_submitted');
    const done = await reconcile(r, sent.attempts[0]!.id);
    expect(done.delivery).toBe('delivered');
    expect(done.attempts[0]!.acceptanceId).toBe(
      w.intake.accepted.get(sent.attempts[0]!.id)!.acceptanceId,
    );

    w.intake.next.push('forged');
    const forged = await send();
    expect(forged.sent.delivery).toBe('unknown');
    expect(forged.sent.attempts[0]!.acceptanceId).toBeNull();
  });

  it('a timeout after remote acceptance reconciles to the single acceptance ID without resending', async () => {
    w.intake.next.push('hang');
    const before = w.intake.received.length;
    const { r, sent } = await send();
    expect(sent.delivery).toBe('unknown');
    expect(sent.attempts[0]).toMatchObject({ state: 'unknown', reason: 'no_reply' });
    const done = await reconcile(r, sent.attempts[0]!.id);
    expect(done.delivery).toBe('delivered');
    expect(w.intake.received.length).toBe(before + 1);
    const ids = await w.q<{ acceptance_id: string }>(
      'SELECT acceptance_id FROM feedback_delivery_attempts WHERE report_id=$1',
      [r.id],
    );
    expect(ids).toEqual([
      { acceptance_id: w.intake.accepted.get(sent.attempts[0]!.id)!.acceptanceId },
    ]);
    const nothing = await w.alice
      .post(`/v1/feedback/reports/${r.id}/reconcile`, { attemptId: sent.attempts[0]!.id }, w.h)
      .expect(409);
    expect(nothing.body.code).toBe('feedback_nothing_to_reconcile');
  }, 60_000);

  it('a dropped connection is unknown, and an intake that never received it gets the same bytes again', async () => {
    w.intake.next.push('drop');
    const dropped = await send();
    expect(dropped.sent.delivery).toBe('unknown');
    expect((await reconcile(dropped.r, dropped.sent.attempts[0]!.id)).delivery).toBe('delivered');

    w.intake.next.push('500');
    const before = w.intake.received.length;
    const { r, sent } = await send();
    expect(sent.attempts[0]).toMatchObject({
      state: 'unknown',
      reason: 'intake_error',
      providerStatus: 500,
    });
    const done = await reconcile(r, sent.attempts[0]!.id);
    expect(done.delivery).toBe('delivered');
    expect(done.attempts[0]!.sendCount).toBe(2);
    const both = w.intake.received.slice(before);
    expect(both).toHaveLength(2);
    expect(both[0]!.key).toBe(both[1]!.key);
    expect(Buffer.compare(both[0]!.raw, both[1]!.raw)).toBe(0);
  });

  it('a rejected report is a draft again and can be sent after review', async () => {
    w.intake.next.push('400');
    const { r, p, sent } = await send();
    expect(sent).toMatchObject({
      status: 'draft',
      delivery: 'rejected',
      description: r.description,
    });
    expect(sent.attempts[0]).toMatchObject({
      state: 'rejected',
      reason: 'intake_rejected',
      providerStatus: 400,
    });
    const resent = FeedbackReport.parse((await w.submit(w.alice, r, p).expect(201)).body);
    expect(resent.delivery).toBe('delivered');
    expect(resent.attempts.map((a) => a.state)).toEqual(['delivered', 'rejected']);
  });

  it('a send interrupted by an API restart is reconciled by its key to one acceptance', async () => {
    w.intake.next.push('hang');
    const r = await w.draft(w.alice);
    const p = await w.preview(w.alice, r);
    const before = w.intake.received.length;
    const pending = w.submit(w.alice, r, p).then(
      (res) => res.status,
      () => 0,
    );
    for (let i = 0; i < 100 && w.intake.received.length === before; i++) await sleep(100);
    expect(w.intake.received.length).toBe(before + 1);
    await w.api.restart();
    await pending;
    const mid = await read(r.id);
    expect(mid.status).toBe('submitted');
    expect(['pending', 'unknown']).toContain(mid.delivery);
    expect(mid.attempts[0]!.reconcilable).toBe(true);
    const done = await reconcile(r, mid.attempts[0]!.id);
    expect(done.delivery).toBe('delivered');
    expect(w.intake.received.length).toBe(before + 1);
    expect(done.attempts[0]!.acceptanceId).toBe(
      w.intake.accepted.get(mid.attempts[0]!.id)!.acceptanceId,
    );
  }, 90_000);
});

describe('preview contract', () => {
  it('returns exactly the payload view and the reviewed binding', async () => {
    const r = await w.draft(w.alice, { diagnostics: [{ key: 'error_code', value: 'not_found' }] });
    const p = FeedbackPreview.parse(
      (
        await w.alice
          .post(`/v1/feedback/reports/${r.id}/preview`, { expectedRevision: r.revision }, w.h)
          .expect(200)
      ).body,
    );
    const after = await read(r.id);
    expect(after.review).toMatchObject({
      reportRevision: r.revision,
      payloadDigest: p.payloadDigest,
      destinationRevision: p.destination!.revision,
      current: true,
    });
  });
});
