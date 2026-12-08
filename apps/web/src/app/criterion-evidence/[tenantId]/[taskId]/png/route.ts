import { NextResponse } from 'next/server';
import { CriterionEvidencePngQuery } from '@aicos/contracts';
import { requireSession } from '@/server/api';
import { webEnv } from '@/server/env';

const UUID = /^[0-9a-f-]{36}$/i;
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

/**
 * Cowork 22a: the verified PNG of one criterion's evidence, through the BFF. Unlike the generic
 * artifact route this is bound to the criterion and the digest the reader showed, never cached,
 * and the API resolves and reauthorizes it afresh on every request.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ tenantId: string; taskId: string }> },
) {
  const { tenantId, taskId } = await params;
  const query = CriterionEvidencePngQuery.safeParse(
    Object.fromEntries(new URL(req.url).searchParams),
  );
  if (!UUID.test(tenantId) || !UUID.test(taskId) || !query.success)
    return new NextResponse('Not found', { status: 404, headers: HEADERS });
  const session = await requireSession(false);
  const url = new URL(
    `/v1/tasks/${encodeURIComponent(taskId)}/criterion-evidence/png`,
    webEnv().API_BASE_URL,
  );
  for (const [k, v] of Object.entries(query.data))
    if (v !== undefined) url.searchParams.set(k, String(v));
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${session.accessToken}`, 'X-Tenant-Id': tenantId },
    cache: 'no-store',
  });
  if (!res.ok || !res.headers.get('content-type')?.startsWith('image/png'))
    return new NextResponse('Not found', {
      status: res.status === 401 ? 401 : 404,
      headers: HEADERS,
    });
  return new NextResponse(await res.arrayBuffer(), {
    headers: { ...HEADERS, 'Content-Type': 'image/png' },
  });
}
