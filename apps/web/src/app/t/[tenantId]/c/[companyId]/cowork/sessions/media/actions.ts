'use server';

import { unstable_rethrow } from 'next/navigation';
import { z } from 'zod';
import {
  SESSION_MEDIA_BYTES_MAX,
  SessionMedia,
  SessionMediaDisposed,
  SessionMediaList,
  SessionMediaPreview,
  SessionMediaSend,
  SessionMediaSent,
  SessionMediaTranscription,
  SessionMediaTranscriptionRequest,
} from '@aicos/contracts';
import { api, type ApiOptions } from '@/server/api';

/**
 * Cowork 14g: the BFF behind the session's media pane. The API authorizes every call again
 * (membership, session role, send authority, uploader) and binds sending and transcription to the
 * reviewed consent digest; inputs are validated with the strict contracts first.
 */
export type MediaResult<T> =
  { ok: true; data: T } | { ok: false; status: number; code: string | null; error: string };

const base = (sessionId: string) => `/v1/cowork-sessions/${encodeURIComponent(sessionId)}/media`;
const one = (sessionId: string, mediaId: string) =>
  `${base(sessionId)}/${encodeURIComponent(mediaId)}`;

async function call<S extends z.ZodType>(
  schema: S,
  path: string,
  opts: ApiOptions,
  fallback: string,
): Promise<MediaResult<z.infer<S>>> {
  try {
    const r = await api(schema, path, { ...opts, canWriteCookies: true });
    if (r.ok) return { ok: true, data: r.data };
    return {
      ok: false,
      status: r.status,
      code: r.problem.code ?? null,
      error: r.problem.detail ?? fallback,
    };
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, status: 0, code: null, error: 'No answer came back.' };
  }
}

const invalid = (error: string): MediaResult<never> => ({
  ok: false,
  status: 400,
  code: 'validation_failed',
  error,
});

export async function listMediaAction(
  tenantId: string,
  sessionId: string,
): Promise<MediaResult<SessionMediaList>> {
  return call(SessionMediaList, base(sessionId), { tenantId }, 'Media could not be read.');
}

/** Stage one chosen file or recording. The bytes go to the API only; nothing else sees them. */
export async function stageMediaAction(
  tenantId: string,
  sessionId: string,
  fd: FormData,
): Promise<MediaResult<SessionMedia>> {
  const file = fd.get('file');
  if (!(file instanceof File) || file.size === 0) return invalid('Choose a file first.');
  if (file.size > SESSION_MEDIA_BYTES_MAX)
    return {
      ok: false,
      status: 413,
      code: 'session_media_too_large',
      error: `This file is larger than ${SESSION_MEDIA_BYTES_MAX / 1024} KiB. Choose a smaller one.`,
    };
  const source = fd.get('source') === 'recording' ? 'recording' : 'file';
  const type = file.type || 'application/octet-stream';
  const clientUploadId = String(fd.get('clientUploadId') ?? '');
  if (!z.uuid().safeParse(clientUploadId).success) return invalid('Try attaching it again.');
  const body = {
    clientUploadId,
    modality: type.startsWith('audio/') ? 'audio' : 'image',
    source,
    recordingOptIn: source === 'recording' && fd.get('recordingOptIn') === 'on',
    privacyClass: fd.get('privacyClass') === 'privateOnly' ? 'privateOnly' : 'standard',
    fileName: source === 'file' && file.name ? file.name.slice(0, 200) : null,
    declaredType: type.slice(0, 100),
    dataBase64: Buffer.from(await file.arrayBuffer()).toString('base64'),
  };
  return call(
    SessionMedia,
    base(sessionId),
    { tenantId, method: 'POST', body },
    'Nothing was stored.',
  );
}

export async function previewMediaAction(
  tenantId: string,
  sessionId: string,
  mediaId: string,
): Promise<MediaResult<SessionMediaPreview>> {
  return call(
    SessionMediaPreview,
    `${one(sessionId, mediaId)}/preview`,
    { tenantId, method: 'POST', body: {} },
    'Where it would go could not be checked.',
  );
}

export async function sendMediaAction(
  tenantId: string,
  sessionId: string,
  mediaId: string,
  input: unknown,
): Promise<MediaResult<SessionMediaSent>> {
  const body = SessionMediaSend.safeParse(input);
  if (!body.success) return invalid('Write a message to send with it.');
  return call(
    SessionMediaSent,
    `${one(sessionId, mediaId)}/send`,
    { tenantId, method: 'POST', body: body.data },
    'Nothing was sent.',
  );
}

export async function transcribeMediaAction(
  tenantId: string,
  sessionId: string,
  mediaId: string,
  input: unknown,
): Promise<MediaResult<SessionMediaTranscription>> {
  const body = SessionMediaTranscriptionRequest.safeParse(input);
  if (!body.success) return invalid('Review it again first.');
  return call(
    SessionMediaTranscription,
    `${one(sessionId, mediaId)}/transcriptions`,
    { tenantId, method: 'POST', body: body.data },
    'Nothing was transcribed.',
  );
}

export async function disposeMediaAction(
  tenantId: string,
  sessionId: string,
  mediaId: string,
  revision: number,
): Promise<MediaResult<SessionMediaDisposed>> {
  return call(
    SessionMediaDisposed,
    one(sessionId, mediaId),
    { tenantId, method: 'DELETE', ifMatch: revision },
    'Nothing was removed.',
  );
}
