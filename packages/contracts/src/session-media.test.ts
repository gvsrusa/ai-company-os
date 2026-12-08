import { describe, expect, it } from 'vitest';
import {
  SessionMediaIntake,
  SessionMediaPreviewRequest,
  SessionMediaSend,
  SessionMediaTranscription,
  SessionMediaTranscriptionRequest,
  declaredEssence,
} from './session-media.js';

const id = '7d0b3f7e-8a51-4a43-9b0e-1f4a2c5d6e70';
const digest = `sha256:${'a'.repeat(64)}`;
const intake = {
  clientUploadId: id,
  modality: 'image',
  source: 'file',
  privacyClass: 'standard',
  fileName: 'chart.png',
  declaredType: 'image/png',
  dataBase64: 'iVBORw0KGgo=',
};

describe('Cowork 14g session media contracts', () => {
  it('stages a file and refuses unknown keys', () => {
    expect(SessionMediaIntake.parse(intake)).toMatchObject({ recordingOptIn: false });
    expect(SessionMediaIntake.safeParse({ ...intake, url: 'http://x' }).success).toBe(false);
    expect(SessionMediaIntake.safeParse({ ...intake, dataBase64: 'not base64!' }).success).toBe(
      false,
    );
  });

  it('requires an explicit opt-in to record, and records audio only', () => {
    const rec = { ...intake, modality: 'audio', source: 'recording', declaredType: 'audio/webm' };
    expect(SessionMediaIntake.safeParse(rec).success).toBe(false);
    expect(SessionMediaIntake.safeParse({ ...rec, recordingOptIn: true }).success).toBe(true);
    expect(
      SessionMediaIntake.safeParse({ ...rec, modality: 'image', recordingOptIn: true }).success,
    ).toBe(false);
  });

  it('binds a send and a transcription to a reviewed digest', () => {
    const send = {
      clientMessageId: id,
      expectedRevision: 3,
      body: 'See this',
      consentDigest: digest,
    };
    expect(SessionMediaSend.parse(send)).toEqual(send);
    expect(SessionMediaSend.safeParse({ ...send, consentDigest: 'sha256:x' }).success).toBe(false);
    expect(SessionMediaSend.safeParse({ ...send, body: '   ' }).success).toBe(false);
    expect(
      SessionMediaTranscriptionRequest.safeParse({ clientAttemptId: id, consentDigest: digest })
        .success,
    ).toBe(true);
    expect(SessionMediaPreviewRequest.safeParse({ purpose: 'send' }).success).toBe(false);
  });

  it('describes an unavailable transcription without text or charge', () => {
    const a = SessionMediaTranscription.parse({
      id,
      mediaId: id,
      clientAttemptId: id,
      consentRevision: 1,
      state: 'unavailable',
      code: 'transcription_backend_unavailable',
      reason: 'No speech-to-text backend is qualified on this deployment.',
      backend: null,
      location: null,
      destination: null,
      requestsSent: 0,
      charge: { settlement: 'none', capMicros: null, settledMicros: null },
      transcript: null,
      createdAt: '2026-12-08T10:00:00.000Z',
      completedAt: '2026-12-08T10:00:00.000Z',
    });
    expect(a.transcript).toBeNull();
  });

  it('reads the essence of a declared type', () => {
    expect(declaredEssence('audio/webm;codecs=opus')).toBe('audio/webm');
    expect(declaredEssence(' Image/PNG ')).toBe('image/png');
  });
});
