import { NextResponse } from 'next/server';
import { isId, transferContent } from '../../intake-bytes';

/**
 * ADR-0219 addendum (09b): the asker's copy of a pinned file, while the relay holds it. Always a
 * download, never rendered: the bytes are whatever someone sent.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ tenantId: string; transferId: string }> },
) {
  const { tenantId, transferId } = await params;
  if (!isId(tenantId) || !isId(transferId)) return new NextResponse('Not found', { status: 404 });
  const res = await transferContent(tenantId, transferId);
  if (!res.ok)
    return new NextResponse(
      res.status === 409
        ? 'This download link expired. Ask the installation for the file again.'
        : 'Not found',
      { status: res.status === 409 ? 409 : 404 },
    );
  const name = new URL(req.url).searchParams.get('name') ?? 'file';
  const safe = name.replace(/[^\w.\- ]/g, '_').slice(0, 200) || 'file';
  return new NextResponse(await res.arrayBuffer(), {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${safe}"`,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    },
  });
}
