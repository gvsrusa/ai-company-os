import { NextResponse } from 'next/server';
import { ArtifactDerivativePageQuery } from '@aicos/contracts';
import { requireSession } from '@/server/api';
import { webEnv } from '@/server/env';

const UUID = /^[0-9a-f-]{36}$/i;
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** The largest image page the inert profile produces (the artifact bound). */
const MAX_BYTES = 5_242_880;
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

/**
 * Cowork 22b (ADR-0233): one validated image page of a criterion-bound derivative, through the
 * BFF. Bound to the criterion selection and the page digest the manifest showed; the API resolves
 * and reauthorizes the selection on every request. The BFF checks the type and bounds again.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ tenantId: string; taskId: string; page: string }> },
) {
  const { tenantId, taskId, page } = await params;
  const query = ArtifactDerivativePageQuery.safeParse(
    Object.fromEntries(new URL(req.url).searchParams),
  );
  const n = /^\d{1,3}$/.test(page) ? Number(page) : -1;
  if (!UUID.test(tenantId) || !UUID.test(taskId) || n < 0 || n > 199 || !query.success)
    return new NextResponse('Not found', { status: 404, headers: HEADERS });
  const session = await requireSession(false);
  const url = new URL(
    `/v1/tasks/${encodeURIComponent(taskId)}/artifact-derivatives/pages/${n}/image`,
    webEnv().API_BASE_URL,
  );
  for (const [k, v] of Object.entries(query.data))
    if (v !== undefined) url.searchParams.set(k, String(v));
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${session.accessToken}`, 'X-Tenant-Id': tenantId },
    cache: 'no-store',
  });
  const notFound = () =>
    new NextResponse('Not found', { status: res.status === 401 ? 401 : 404, headers: HEADERS });
  if (!res.ok || res.headers.get('content-type') !== 'image/png') return notFound();
  const body = new Uint8Array(await res.arrayBuffer());
  if (body.length > MAX_BYTES || PNG.some((b, i) => body[i] !== b)) return notFound();
  return new NextResponse(body, { headers: { ...HEADERS, 'Content-Type': 'image/png' } });
}
