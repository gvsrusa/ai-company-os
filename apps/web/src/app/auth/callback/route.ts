import { cookies } from 'next/headers';
import { NextResponse, type NextRequest } from 'next/server';
import { completeLogin } from '@/server/oidc';
import { readTx, txCookie, writeSession } from '@/server/session';
import { webEnv } from '@/server/env';

export async function GET(req: NextRequest): Promise<NextResponse> {
  const jar = await cookies();
  const tx = await readTx(jar);
  jar.delete(txCookie());
  const base = webEnv().APP_BASE_URL;
  if (!tx) return NextResponse.redirect(new URL('/signed-out?reason=expired', base));
  try {
    // Rebuild the callback URL on the configured origin so validation never trusts Host headers.
    const current = new URL(`/auth/callback${req.nextUrl.search}`, base);
    await writeSession(jar, await completeLogin(current, tx));
  } catch {
    return NextResponse.redirect(new URL('/signed-out?reason=failed', base));
  }
  return NextResponse.redirect(new URL(tx.returnTo, base));
}
