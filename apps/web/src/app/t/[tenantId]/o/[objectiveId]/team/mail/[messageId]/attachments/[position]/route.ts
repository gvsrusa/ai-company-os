import { NextResponse } from 'next/server';
import { requireSession } from '@/server/api';
import { webEnv } from '@/server/env';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * ADR-0230: one team-mail attachment, read through the BFF with a fresh authorization each time
 * (the API checks the recipient, delivery, sender authority, revocation and digest). Nothing is
 * cached, because access can end at any moment.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ tenantId: string; messageId: string; position: string }> },
) {
  const { tenantId, messageId, position } = await params;
  if (!UUID.test(tenantId) || !UUID.test(messageId) || !/^[0-4]$/.test(position))
    return new NextResponse('Not found', { status: 404 });
  const session = await requireSession(true);
  const res = await fetch(
    new URL(
      `/v1/team-mail/${encodeURIComponent(messageId)}/attachments/${position}`,
      webEnv().API_BASE_URL,
    ),
    {
      headers: { Authorization: `Bearer ${session.accessToken}`, 'X-Tenant-Id': tenantId },
      cache: 'no-store',
    },
  );
  if (!res.ok) {
    // Say why the bytes are withheld (revoked, authority ended, changed), never the bytes.
    const problem = (await res.json().catch(() => null)) as { detail?: string } | null;
    const status = res.status === 401 ? 401 : res.status === 409 ? 409 : 404;
    return new NextResponse(
      status === 409 && problem?.detail ? problem.detail : 'This attachment cannot be opened.',
      {
        status,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      },
    );
  }
  const type = (res.headers.get('content-type') ?? '').startsWith('image/png')
    ? 'image/png'
    : 'text/plain; charset=utf-8';
  return new NextResponse(await res.arrayBuffer(), {
    headers: {
      'Content-Type': type,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    },
  });
}
