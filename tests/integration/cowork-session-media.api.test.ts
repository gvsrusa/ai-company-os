import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SessionMediaDisposed,
  SessionMediaList,
  SessionMediaSent,
  SessionMediaTranscription,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { runNativeJob, startRustApi, type RustTestApi } from '../support/native-api.js';
import { folderWorld, type FolderWorld } from '../support/folder-grants.js';
import { usageWorld, type UsageWorld } from '../support/session-usage.js';
import {
  content,
  intake,
  mediaBase,
  png,
  preview,
  sha,
  stage,
  wav,
} from '../support/session-media.js';

/**
 * Cowork 14g (ADR-0245): consented media in a session, transcription attempts and disposal.
 * Real PostgreSQL (RLS as app_runtime), Keycloak principals and the native API. Session `a` has
 * alice (owner), dave (member) and carol (auditor) as role holders; session `b` only alice.
 */
let db: TestDatabase;
let api: RustTestApi;
let w: FolderWorld;
let u: UsageWorld;
let a: string;
let b: string;

const q = async <T extends object>(sql: string, args: unknown[] = []) =>
  (await db.su.query(sql, args)).rows as T[];
const list = async (who = w.alice, sid = a) =>
  SessionMediaList.parse((await who.get(mediaBase(sid), w.h).expect(200)).body);
const revisionOf = async (sid: string) =>
  (await q<{ r: number }>(`SELECT revision r FROM cowork_sessions WHERE id = $1`, [sid]))[0]!.r;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  w = await folderWorld(api, 'session-media');
  u = await usageWorld(w);
  a = u.ids.a!;
  b = u.ids.b!;
}, 240_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('Cowork 14g: staging', () => {
  it('stages an image with its sniffed type, dimensions and digest; a retry is the same item', async () => {
    const bytes = png(4, 3);
    const body = intake(bytes);
    const m = await stage(w.alice, w.h, a, body);
    expect(m).toMatchObject({
      modality: 'image',
      source: 'file',
      sniffedType: 'image/png',
      byteSize: bytes.length,
      digest: sha(bytes),
      dimensions: { width: 4, height: 3 },
      durationMs: null,
      state: 'staged',
      consentRevision: 0,
      canSend: true,
      canDispose: true,
      disposal: null,
    });
    const hours = (Date.parse(m.expiresAt!) - Date.parse(m.createdAt)) / 3_600_000;
    expect(hours).toBeCloseTo(24, 1);
    const again = await w.alice.post(mediaBase(a), body, w.h).expect(200);
    expect(again.body.id).toBe(m.id);
    const reuse = await w.alice
      .post(mediaBase(a), { ...body, dataBase64: png(5, 5).toString('base64') }, w.h)
      .expect(422);
    expect(reuse.body.code).toBe('idempotency_key_reuse');
    expect(Buffer.compare((await content(w.alice, w.h, a, m.id).expect(200)).body, bytes)).toBe(0);
  });

  it('refuses malformed, mismatched and oversized input, storing nothing', async () => {
    const before = (await q<{ n: string }>(`SELECT count(*) n FROM cowork_session_media`))[0]!.n;
    const junk = await w.alice
      .post(mediaBase(a), intake(Buffer.from('not an image at all')), w.h)
      .expect(422);
    expect(junk.body.code).toBe('session_media_unsupported');
    const lie = await w.alice
      .post(mediaBase(a), intake(png(), { declaredType: 'image/jpeg' }), w.h)
      .expect(422);
    expect(lie.body.code).toBe('session_media_type_mismatch');
    const wrongModality = await w.alice
      .post(mediaBase(a), intake(wav(1), { declaredType: 'audio/wav' }), w.h)
      .expect(422);
    expect(wrongModality.body.code).toBe('session_media_type_mismatch');
    const huge = await w.alice.post(mediaBase(a), intake(png(9000, 2)), w.h).expect(413);
    expect(huge.body.code).toBe('session_media_too_large');
    const heavy = Buffer.concat([png(), Buffer.alloc(600 * 1024)]);
    const big = await w.alice.post(mediaBase(a), intake(heavy), w.h);
    expect(big.status).toBe(413);
    await w.alice.post(mediaBase(a), { ...intake(png()), extra: 1 }, w.h).expect(400);
    const after = (await q<{ n: string }>(`SELECT count(*) n FROM cowork_session_media`))[0]!.n;
    expect(after).toBe(before);
  });

  it('records audio only with an explicit opt-in and measures its duration', async () => {
    const rec = intake(wav(2), {
      modality: 'audio',
      source: 'recording',
      declaredType: 'audio/wav',
      fileName: null,
    });
    const no = await w.alice.post(mediaBase(a), rec, w.h).expect(400);
    expect(JSON.stringify(no.body)).toContain('recordingOptIn');
    const m = await stage(w.alice, w.h, a, { ...rec, recordingOptIn: true });
    expect(m).toMatchObject({ modality: 'audio', source: 'recording', durationMs: 2000 });
    expect(m.dimensions).toBeNull();
    // A WebM recording head (MediaRecorder output) states no duration: none is claimed.
    const webm = Buffer.concat([
      Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84]),
      Buffer.from('webm'),
      Buffer.alloc(32, 1),
    ]);
    const wm = await stage(w.alice, w.h, a, {
      ...rec,
      clientUploadId: randomUUID(),
      recordingOptIn: true,
      declaredType: 'audio/webm;codecs=opus',
      dataBase64: webm.toString('base64'),
    });
    expect(wm).toMatchObject({ sniffedType: 'audio/webm', durationMs: null });
  });

  it('keeps staged media personal to its uploader', async () => {
    const m = await stage(w.alice, w.h, a, intake(png()));
    const dave = await list(w.dave);
    expect(dave.items.map((x) => x.id)).not.toContain(m.id);
    await content(w.dave, w.h, a, m.id).expect(404);
    await w.dave.post(`${mediaBase(a)}/${m.id}/preview`, {}, w.h).expect(404);
  });
});

describe('Cowork 14g: consent and sending', () => {
  it('previews the destination, audience, charge and retention, and offers no unqualified model', async () => {
    const m = await stage(w.alice, w.h, a, intake(png()));
    const p = await preview(w.alice, w.h, a, m.id);
    expect(p.consentRevision).toBe(1);
    expect(p.send.available).toBe(true);
    expect(p.send.destination).toMatchObject({
      kind: 'session',
      state: 'available',
      location: 'platform',
      audience: 3,
      estimateMicros: 0,
      capMicros: 0,
      model: null,
    });
    expect(p.send.destination.retention).toMatch(/30 days/);
    expect(p.send.alternatives).toEqual([
      expect.objectContaining({
        kind: 'model',
        state: 'unavailable',
        code: 'media_model_input_unavailable',
      }),
    ]);
    expect(p.transcription).toMatchObject({
      available: false,
      destination: { kind: 'transcription', code: 'transcription_not_applicable' },
    });
    // Reviewing again records the next consent revision; the earlier digest no longer confirms.
    const again = await preview(w.alice, w.h, a, m.id);
    expect(again.consentRevision).toBe(2);
    expect(again.send.consentDigest).toBe(p.send.consentDigest);
    const rows = await q<{ n: string }>(
      `SELECT count(*) n FROM cowork_session_media_consents WHERE media_id = $1`,
      [m.id],
    );
    expect(rows[0]!.n).toBe('4');
  });

  it('sends exactly the reviewed media pinned to one message; role holders read the bytes', async () => {
    const bytes = png(6, 2, [200, 10, 10]);
    const m = await stage(w.alice, w.h, a, intake(bytes));
    const p = await preview(w.alice, w.h, a, m.id);
    const body = {
      clientMessageId: randomUUID(),
      expectedRevision: await revisionOf(a),
      body: 'The failing chart',
      consentDigest: p.send.consentDigest,
    };
    const r = await w.alice.post(`${mediaBase(a)}/${m.id}/send`, body, w.h).expect(201);
    const sent = SessionMediaSent.parse(r.body);
    expect(sent.replayed).toBe(false);
    expect(sent.media).toMatchObject({
      state: 'sent',
      messageId: sent.message.id,
      expiresAt: null,
    });
    expect(sent.message.body).toBe('The failing chart');
    // A lost reply replays the same message.
    const again = SessionMediaSent.parse(
      (await w.alice.post(`${mediaBase(a)}/${m.id}/send`, body, w.h).expect(200)).body,
    );
    expect(again).toMatchObject({ replayed: true, message: { id: sent.message.id } });
    // Every role holder sees and reads the attachment; only the uploader may revoke it.
    for (const who of [w.dave, w.carol]) {
      const item = (await list(who)).items.find((x) => x.id === m.id)!;
      expect(item).toMatchObject({ state: 'sent', canSend: false, canDispose: false });
      expect(Buffer.compare((await content(who, w.h, a, m.id).expect(200)).body, bytes)).toBe(0);
    }
    const again2 = await w.alice.post(`${mediaBase(a)}/${m.id}/preview`, {}, w.h).expect(409);
    expect(again2.body.code).toBe('session_media_already_sent');
  });

  it('refuses a send whose audience changed after review, and a stale message revision', async () => {
    const m = await stage(w.alice, w.h, b, intake(png()));
    const p = await preview(w.alice, w.h, b, m.id);
    expect(p.send.destination.audience).toBe(1);
    await w.alice
      .put(
        `/v1/cowork-sessions/${b}/participants/${u.ids.dave}`,
        { canManage: false },
        { ...w.h, 'If-Match': '"0"' },
      )
      .expect(200);
    const send = (digest: string, rev: number) =>
      w.alice.post(
        `${mediaBase(b)}/${m.id}/send`,
        {
          clientMessageId: randomUUID(),
          expectedRevision: rev,
          body: 'Look',
          consentDigest: digest,
        },
        w.h,
      );
    const stale = await send(p.send.consentDigest, await revisionOf(b)).expect(412);
    expect(stale.body.code).toBe('session_media_consent_stale');
    const fresh = await preview(w.alice, w.h, b, m.id);
    expect(fresh.send.destination.audience).toBe(2);
    expect(fresh.send.consentDigest).not.toBe(p.send.consentDigest);
    const behind = await send(fresh.send.consentDigest, (await revisionOf(b)) + 5).expect(412);
    expect(behind.body.code).toBe('precondition_failed');
    expect(
      (await q<{ s: string }>(`SELECT state s FROM cowork_session_media WHERE id=$1`, [m.id]))[0]!
        .s,
    ).toBe('staged');
    await send(fresh.send.consentDigest, await revisionOf(b)).expect(201);
  });
});

describe('Cowork 14g: transcription', () => {
  it('records an honest unavailable attempt: no backend, nothing sent, nothing charged', async () => {
    const m = await stage(
      w.alice,
      w.h,
      a,
      intake(wav(1), { modality: 'audio', declaredType: 'audio/x-wav', fileName: 'note.wav' }),
    );
    const p = await preview(w.alice, w.h, a, m.id);
    expect(p.transcription).toMatchObject({
      available: false,
      destination: {
        kind: 'transcription',
        state: 'unavailable',
        code: 'transcription_backend_unavailable',
        cloudFallback: 'notApplicable',
      },
    });
    expect(p.send.alternatives[0]).toMatchObject({ kind: 'model', state: 'unavailable' });
    const body = { clientAttemptId: randomUUID(), consentDigest: p.transcription.consentDigest };
    const r = await w.alice.post(`${mediaBase(a)}/${m.id}/transcriptions`, body, w.h).expect(201);
    const t = SessionMediaTranscription.parse(r.body);
    expect(t).toMatchObject({
      state: 'unavailable',
      code: 'transcription_backend_unavailable',
      requestsSent: 0,
      charge: { settlement: 'none', settledMicros: null },
      transcript: null,
      backend: null,
    });
    const read = await w.alice
      .get(`${mediaBase(a)}/${m.id}/transcriptions/${t.id}`, w.h)
      .expect(200);
    expect(read.body).toEqual(r.body);
    await w.alice.post(`${mediaBase(a)}/${m.id}/transcriptions`, body, w.h).expect(200);
    const stale = await w.alice
      .post(
        `${mediaBase(a)}/${m.id}/transcriptions`,
        { clientAttemptId: randomUUID(), consentDigest: p.send.consentDigest },
        w.h,
      )
      .expect(412);
    expect(stale.body.code).toBe('session_media_consent_stale');
    // Another person cannot read the attempt (personal), even as a role holder.
    await w.dave.get(`${mediaBase(a)}/${m.id}/transcriptions/${t.id}`, w.h).expect(404);
  });

  it('keeps private-only audio off every cloud destination', async () => {
    const m = await stage(
      w.alice,
      w.h,
      a,
      intake(wav(1), {
        modality: 'audio',
        declaredType: 'audio/wav',
        privacyClass: 'privateOnly',
      }),
    );
    const p = await preview(w.alice, w.h, a, m.id);
    expect(p.privacyClass).toBe('privateOnly');
    expect(p.send.alternatives[0]).toMatchObject({
      kind: 'model',
      state: 'denied',
      cloudFallback: 'denied',
    });
    expect(p.transcription.destination).toMatchObject({
      state: 'denied',
      code: 'transcription_private_backend_unavailable',
      cloudFallback: 'denied',
    });
    const t = SessionMediaTranscription.parse(
      (
        await w.alice
          .post(
            `${mediaBase(a)}/${m.id}/transcriptions`,
            { clientAttemptId: randomUUID(), consentDigest: p.transcription.consentDigest },
            w.h,
          )
          .expect(201)
      ).body,
    );
    expect(t).toMatchObject({ code: 'transcription_private_backend_unavailable', requestsSent: 0 });
  });
});

describe('Cowork 14g: disposal', () => {
  it('discards staged media at its revision, removing the bytes with a verified receipt', async () => {
    const m = await stage(w.alice, w.h, a, intake(png()));
    const path = `${mediaBase(a)}/${m.id}`;
    await w.alice.delete(path, w.h).expect(428);
    await w.alice.delete(path, { ...w.h, 'If-Match': '"9"' }).expect(412);
    const r = await w.alice.delete(path, { ...w.h, 'If-Match': `"${m.revision}"` }).expect(200);
    const d = SessionMediaDisposed.parse(r.body).media;
    expect(d).toMatchObject({
      state: 'discarded',
      fileName: null,
      canSend: false,
      disposal: { reason: 'discarded', bytesRemoved: true, digest: m.digest },
    });
    const bytes = await q(`SELECT 1 FROM cowork_session_media_bytes WHERE media_id = $1`, [m.id]);
    expect(bytes).toHaveLength(0);
    expect((await content(w.alice, w.h, a, m.id).expect(410)).body).toBeTruthy();
    const late = await w.alice.post(`${path}/preview`, {}, w.h).expect(410);
    expect(late.body.code).toBe('session_media_disposed');
    await w.alice.delete(path, { ...w.h, 'If-Match': `"${d.revision}"` }).expect(410);
  });

  it('discards during processing: an in-flight attempt is closed and its draft goes too', async () => {
    const m = await stage(
      w.alice,
      w.h,
      a,
      intake(wav(1), { modality: 'audio', declaredType: 'audio/wav' }),
    );
    const p = await preview(w.alice, w.h, a, m.id);
    // What a qualified backend's claim would leave behind while it works (none exists here).
    await db.su.query(
      `INSERT INTO cowork_session_media_transcriptions
         (tenant_id, session_id, media_id, user_id, client_attempt_id, consent_revision,
          consent_digest, state, backend, location, requests_sent, cap_micros)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', 'stand-in', 'privateLocal', 1, 0)`,
      [
        w.tenant,
        a,
        m.id,
        u.ids.alice,
        randomUUID(),
        p.consentRevision,
        p.transcription.consentDigest,
      ],
    );
    const r = await w.alice
      .delete(`${mediaBase(a)}/${m.id}`, { ...w.h, 'If-Match': `"${m.revision}"` })
      .expect(200);
    expect(SessionMediaDisposed.parse(r.body).media.disposal).toMatchObject({
      reason: 'discarded',
      attemptsClosed: 1,
      bytesRemoved: true,
    });
    const att = await q<{ state: string; transcript: string | null }>(
      `SELECT state, transcript FROM cowork_session_media_transcriptions WHERE media_id = $1`,
      [m.id],
    );
    expect(att).toEqual([{ state: 'discarded', transcript: null }]);
  });

  it('revokes a sent attachment: readers lose the bytes, the message stays', async () => {
    const m = await stage(w.alice, w.h, a, intake(png()));
    const p = await preview(w.alice, w.h, a, m.id);
    const sent = SessionMediaSent.parse(
      (
        await w.alice
          .post(
            `${mediaBase(a)}/${m.id}/send`,
            {
              clientMessageId: randomUUID(),
              expectedRevision: await revisionOf(a),
              body: 'Temporary',
              consentDigest: p.send.consentDigest,
            },
            w.h,
          )
          .expect(201)
      ).body,
    );
    await content(w.dave, w.h, a, m.id).expect(200);
    // Only the uploader revokes.
    await w.dave
      .delete(`${mediaBase(a)}/${m.id}`, { ...w.h, 'If-Match': `"${sent.media.revision}"` })
      .expect(404);
    const r = await w.alice
      .delete(`${mediaBase(a)}/${m.id}`, { ...w.h, 'If-Match': `"${sent.media.revision}"` })
      .expect(200);
    expect(SessionMediaDisposed.parse(r.body).media).toMatchObject({
      state: 'revoked',
      disposal: { reason: 'revoked', bytesRemoved: true },
    });
    const seen = (await list(w.dave)).items.find((x) => x.id === m.id)!;
    expect(seen).toMatchObject({ state: 'revoked', disposal: { reason: 'revoked' } });
    await content(w.dave, w.h, a, m.id).expect(410);
    const msg = await q(`SELECT 1 FROM cowork_session_messages WHERE id = $1`, [sent.message.id]);
    expect(msg).toHaveLength(1);
  });

  it('disposes of abandoned uploads after a restart, from any instance, within the deadline', async () => {
    const m = await stage(w.alice, w.h, a, intake(png()));
    const kept = await stage(w.alice, w.h, a, intake(png()));
    // The request that staged it is long gone; its 24 hours have passed.
    await db.su.query(
      `UPDATE cowork_session_media SET expires_at = now() - interval '1 minute' WHERE id = $1`,
      [m.id],
    );
    await api.restart();
    const pass = await runNativeJob(db.runtimeUrl, 'dispose-session-media', api.nativeEnv);
    expect(pass.disposed).toBeGreaterThanOrEqual(1);
    const rows = await q<{ id: string; state: string }>(
      `SELECT id, state FROM cowork_session_media WHERE id = ANY($1)`,
      [[m.id, kept.id]],
    );
    expect(Object.fromEntries(rows.map((r) => [r.id, r.state]))).toEqual({
      [m.id]: 'expired',
      [kept.id]: 'staged',
    });
    const receipt = await q<{ reason: string; bytes_removed: boolean; disposed_by: string | null }>(
      `SELECT reason, bytes_removed, disposed_by FROM cowork_session_media_disposals WHERE media_id = $1`,
      [m.id],
    );
    expect(receipt).toEqual([{ reason: 'expired', bytes_removed: true, disposed_by: null }]);
    const item = (await list()).items.find((x) => x.id === m.id)!;
    expect(item).toMatchObject({
      state: 'expired',
      expiresAt: null,
      disposal: { reason: 'expired' },
    });
    // Expired before the sweeper ran: nothing is reviewed or sent from it.
    const s2 = await stage(w.alice, w.h, a, intake(png()));
    await db.su.query(
      `UPDATE cowork_session_media SET expires_at = now() - interval '1 second' WHERE id = $1`,
      [s2.id],
    );
    const late = await w.alice.post(`${mediaBase(a)}/${s2.id}/preview`, {}, w.h).expect(410);
    expect(late.body.code).toBe('session_media_disposed');
  });

  it('leaves a receipt when media goes with its purged session', async () => {
    const m = await stage(w.alice, w.h, b, intake(png()));
    await db.su.query(
      `UPDATE cowork_sessions SET last_used_at = now() - interval '31 days' WHERE id = $1`,
      [b],
    );
    await db.su.query(`SELECT public.cowork_session_purge($1)`, [w.tenant]);
    const receipt = await q<{ reason: string }>(
      `SELECT reason FROM cowork_session_media_disposals WHERE media_id = $1`,
      [m.id],
    );
    expect(receipt).toEqual([{ reason: 'session_purged' }]);
    expect(
      await q(`SELECT 1 FROM cowork_session_media_bytes WHERE media_id = $1`, [m.id]),
    ).toHaveLength(0);
  });
});
