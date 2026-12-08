import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import { requireSession } from '@/server/api';
import { webEnv } from '@/server/env';

const UUID = /^[0-9a-f-]{36}$/i;
const MAX_BYTES = 5_242_880;
const TYPES = new Set(['image/png', 'image/jpeg']);
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

/** The type the bytes' own signature names. */
function sniff(b: Uint8Array) {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  return null;
}

/**
 * Cowork 23b (ADR-0238 addendum): one identified output of a production batch, through the BFF.
 * The API rechecks the job, the caller's access to every input and the stored digest; the BFF
 * checks the role, the type against the bytes' signature, the bound and the stated digest (ETag)
 * again. Production images are never served by the raw artifact route.
 */
export async function GET(
  _req: Request,
  {
    params,
  }: {
    params: Promise<{
      tenantId: string;
      taskId: string;
      jobId: string;
      role: string;
      outputId: string;
    }>;
  },
) {
  const { tenantId, taskId, jobId, role, outputId } = await params;
  if (![tenantId, taskId, jobId, outputId].every((v) => UUID.test(v)) || role !== 'image')
    return new NextResponse('Not found', { status: 404, headers: HEADERS });
  const session = await requireSession(false);
  const res = await fetch(
    new URL(
      `/v1/tasks/${encodeURIComponent(taskId)}/artifact-productions/${encodeURIComponent(jobId)}/outputs/image/${encodeURIComponent(outputId)}`,
      webEnv().API_BASE_URL,
    ),
    {
      headers: { Authorization: `Bearer ${session.accessToken}`, 'X-Tenant-Id': tenantId },
      cache: 'no-store',
    },
  );
  const notFound = () =>
    new NextResponse('Not found', { status: res.status === 401 ? 401 : 404, headers: HEADERS });
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || !TYPES.has(type)) return notFound();
  const body = new Uint8Array(await res.arrayBuffer());
  const stated = res.headers.get('etag')?.replace(/^"|"$/g, '');
  const actual = `sha256:${createHash('sha256').update(body).digest('hex')}`;
  if (body.length === 0 || body.length > MAX_BYTES || (stated && stated !== actual))
    return notFound();
  if (sniff(body) !== type) return notFound();
  return new NextResponse(body, {
    headers: {
      ...HEADERS,
      'Content-Type': type,
      'Content-Disposition': `attachment; filename="image-${outputId.slice(0, 8)}.${type === 'image/png' ? 'png' : 'jpg'}"`,
    },
  });
}
