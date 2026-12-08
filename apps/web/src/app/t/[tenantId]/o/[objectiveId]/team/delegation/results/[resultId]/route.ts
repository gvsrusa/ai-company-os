import { NextResponse } from 'next/server';
import { requireSession } from '@/server/api';
import { webEnv } from '@/server/env';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * ADR-0230 addendum (17b): one staged delegation result, read through the BFF with a fresh
 * authorization each time. The API verifies the pinned digest and records that this person
 * opened it (an independent reviewer must open each selected result before deciding).
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ tenantId: string; resultId: string }> },
) {
  const { tenantId, resultId } = await params;
  if (!UUID.test(tenantId) || !UUID.test(resultId))
    return new NextResponse('Not found', { status: 404 });
  const session = await requireSession(true);
  const res = await fetch(
    new URL(
      `/v1/team-assignment-results/${encodeURIComponent(resultId)}/content`,
      webEnv().API_BASE_URL,
    ),
    {
      headers: { Authorization: `Bearer ${session.accessToken}`, 'X-Tenant-Id': tenantId },
      cache: 'no-store',
    },
  );
  if (!res.ok) {
    const problem = (await res.json().catch(() => null)) as { detail?: string } | null;
    const status = res.status === 401 ? 401 : res.status === 409 ? 409 : 404;
    return new NextResponse(
      status === 409 && problem?.detail ? problem.detail : 'This result cannot be opened.',
      {
        status,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      },
    );
  }
  // Always shown as plain text in a sandbox: staged files are code and data, never markup.
  return new NextResponse(await res.arrayBuffer(), {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    },
  });
}
