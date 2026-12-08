import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import { requireSession } from '@/server/api';
import { webEnv } from '@/server/env';

const UUID = /^[0-9a-f-]{36}$/i;
const MAX_BYTES = 5_242_880;
const TYPES = {
  workbook: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv; charset=utf-8',
  deck: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pdf: 'application/pdf',
  markdown: 'text/markdown; charset=utf-8',
} as const;
const NAMES = {
  workbook: 'workbook.xlsx',
  csv: 'summary.csv',
  deck: 'deck.pptx',
  pdf: 'converted.pdf',
  markdown: 'converted.md',
} as const;
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

/**
 * Cowork 23a/23d (ADR-0238): a produced workbook, CSV, deck, PDF or Markdown file, through the BFF, always as an attachment. The
 * API rechecks the job, the caller's access to every input and the stored digest; the BFF checks
 * the type, the bound and the digest the API stated (ETag) again. These outputs are never served by the
 * raw artifact route.
 */
export async function GET(
  _req: Request,
  {
    params,
  }: { params: Promise<{ tenantId: string; taskId: string; jobId: string; role: string }> },
) {
  const { tenantId, taskId, jobId, role } = await params;
  if (![tenantId, taskId, jobId].every((v) => UUID.test(v)) || !Object.hasOwn(TYPES, role))
    return new NextResponse('Not found', { status: 404, headers: HEADERS });
  const session = await requireSession(false);
  const res = await fetch(
    new URL(
      `/v1/tasks/${encodeURIComponent(taskId)}/artifact-productions/${encodeURIComponent(jobId)}/outputs/${role}`,
      webEnv().API_BASE_URL,
    ),
    {
      headers: { Authorization: `Bearer ${session.accessToken}`, 'X-Tenant-Id': tenantId },
      cache: 'no-store',
    },
  );
  const notFound = () =>
    new NextResponse('Not found', { status: res.status === 401 ? 401 : 404, headers: HEADERS });
  if (!res.ok || res.headers.get('content-type') !== TYPES[role as keyof typeof TYPES])
    return notFound();
  const body = new Uint8Array(await res.arrayBuffer());
  const stated = res.headers.get('etag')?.replace(/^"|"$/g, '');
  const actual = `sha256:${createHash('sha256').update(body).digest('hex')}`;
  if (body.length === 0 || body.length > MAX_BYTES || (stated && stated !== actual))
    return notFound();
  if ((role === 'workbook' || role === 'deck') && !(body[0] === 0x50 && body[1] === 0x4b))
    return notFound();
  if (role === 'pdf' && Buffer.from(body.subarray(0, 5)).toString('latin1') !== '%PDF-')
    return notFound();
  return new NextResponse(body, {
    headers: {
      ...HEADERS,
      'Content-Type': TYPES[role as keyof typeof TYPES],
      'Content-Disposition': `attachment; filename="${NAMES[role as keyof typeof TYPES]}"`,
    },
  });
}
