import { cookies } from 'next/headers';
import { NextResponse, type NextRequest } from 'next/server';
import { beginLogin } from '@/server/oidc';
import { safeReturnTo, writeTx } from '@/server/session';

export async function GET(req: NextRequest): Promise<NextResponse> {
  const { url, tx } = await beginLogin(safeReturnTo(req.nextUrl.searchParams.get('returnTo')));
  await writeTx(await cookies(), tx);
  return NextResponse.redirect(url);
}
