import { NextResponse } from 'next/server';
import { isId, sendItemBytes } from '../../../../intake-bytes';

/**
 * ADR-0219 addendum (09b): the picker sends one declared file's bytes here; they go on to the
 * API's private relay unchanged. PUT with a SameSite=Lax session cookie is not reachable from
 * another site; a browser that says the request is cross-site is refused outright.
 */
export async function PUT(
  req: Request,
  { params }: { params: Promise<{ tenantId: string; intakeId: string; itemId: string }> },
) {
  const { tenantId, intakeId, itemId } = await params;
  if (![tenantId, intakeId, itemId].every(isId))
    return NextResponse.json({ code: 'not_found' }, { status: 404 });
  const site = req.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin')
    return NextResponse.json({ code: 'forbidden' }, { status: 403 });
  const res = await sendItemBytes(tenantId, intakeId, itemId, await req.arrayBuffer());
  return new NextResponse(await res.text(), {
    status: res.status,
    headers: { 'Content-Type': res.headers.get('content-type') ?? 'application/json' },
  });
}
