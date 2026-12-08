import { NextResponse } from 'next/server';
import { requireSession } from '@/server/api';
import { webEnv } from '@/server/env';

const UUID = /^[0-9a-f-]{36}$/i;
const TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'private, no-store',
};

/**
 * Cowork 27 (ADR-0239): the exact screenshot a report would send, through the BFF. The API
 * returns it only to the reporting person, afresh on every request; it is never cached.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ tenantId: string; companyId: string; reportId: string }> },
) {
  const { tenantId, reportId } = await params;
  if (!UUID.test(tenantId) || !UUID.test(reportId))
    return new NextResponse('Not found', { status: 404, headers: HEADERS });
  const session = await requireSession(false);
  const res = await fetch(
    new URL(
      `/v1/feedback/reports/${encodeURIComponent(reportId)}/screenshot`,
      webEnv().API_BASE_URL,
    ),
    {
      headers: { Authorization: `Bearer ${session.accessToken}`, 'X-Tenant-Id': tenantId },
      cache: 'no-store',
    },
  );
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || !TYPES.has(type))
    return new NextResponse('Not found', {
      status: res.status === 401 ? 401 : 404,
      headers: HEADERS,
    });
  return new NextResponse(await res.arrayBuffer(), {
    headers: { ...HEADERS, 'Content-Type': type },
  });
}
