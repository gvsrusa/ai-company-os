import { NextResponse } from 'next/server';
import { SESSION_MEDIA_AUDIO_TYPES, SESSION_MEDIA_IMAGE_TYPES } from '@aicos/contracts';
import { requireSession } from '@/server/api';
import { webEnv } from '@/server/env';

const UUID = /^[0-9a-f-]{36}$/i;
const TYPES = new Set<string>([...SESSION_MEDIA_IMAGE_TYPES, ...SESSION_MEDIA_AUDIO_TYPES]);
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'private, no-store',
};

/**
 * Cowork 14g (ADR-0245): the exact bytes of one session media item, through the BFF. The API
 * serves staged media only to its uploader and a sent attachment to the session's role holders,
 * afresh on every request; a removed item answers 410 and nothing is cached.
 */
export async function GET(
  _req: Request,
  {
    params,
  }: {
    params: Promise<{ tenantId: string; companyId: string; sessionId: string; mediaId: string }>;
  },
) {
  const { tenantId, sessionId, mediaId } = await params;
  if (![tenantId, sessionId, mediaId].every((x) => UUID.test(x)))
    return new NextResponse('Not found', { status: 404, headers: HEADERS });
  const session = await requireSession(false);
  const res = await fetch(
    new URL(
      `/v1/cowork-sessions/${encodeURIComponent(sessionId)}/media/${encodeURIComponent(mediaId)}/content`,
      webEnv().API_BASE_URL,
    ),
    {
      headers: { Authorization: `Bearer ${session.accessToken}`, 'X-Tenant-Id': tenantId },
      cache: 'no-store',
    },
  );
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || !TYPES.has(type))
    return new NextResponse(res.status === 410 ? 'Removed' : 'Not found', {
      status: res.status === 401 ? 401 : res.status === 410 ? 410 : 404,
      headers: HEADERS,
    });
  return new NextResponse(await res.arrayBuffer(), {
    headers: { ...HEADERS, 'Content-Type': type },
  });
}
