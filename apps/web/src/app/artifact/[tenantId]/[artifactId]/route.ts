import { NextResponse } from 'next/server';
import { apiArtifact } from '@/server/api';

const UUID = /^[0-9a-f-]{36}$/i;

/** Streams an artifact (screenshot or text log) to the signed-in user through the BFF. */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ tenantId: string; artifactId: string }> },
) {
  const { tenantId, artifactId } = await params;
  if (!UUID.test(tenantId) || !UUID.test(artifactId))
    return new NextResponse('Not found', { status: 404 });
  const r = await apiArtifact(tenantId, artifactId);
  if (!r.ok) return new NextResponse('Not found', { status: r.status === 401 ? 401 : 404 });
  const type = r.contentType.startsWith('image/png') ? 'image/png' : 'text/plain; charset=utf-8';
  return new NextResponse(r.body, {
    headers: {
      'Content-Type': type,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=3600',
    },
  });
}
