import { NextResponse, type NextRequest } from 'next/server';
import { refreshSession } from '@/server/oidc';
import { readSession, writeSession } from '@/server/session';

/**
 * Runs before every page/action: requires a session, refreshes tokens shortly before expiry
 * (cookies can be written here but not during rendering), and forwards the path for
 * post-login return. Server-side only; tokens never reach the browser (ADR-0016).
 */
export async function proxy(req: NextRequest): Promise<NextResponse> {
  const returnTo = `${req.nextUrl.pathname}${req.nextUrl.search}`;
  const login = () =>
    NextResponse.redirect(
      new URL(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`, req.nextUrl),
    );

  const session = await readSession(req.cookies);
  if (!session) return login();

  const requestHeaders = new Headers(req.headers);
  requestHeaders.set('x-aicos-path', returnTo);

  if (session.accessExpiresAt - 60 > Math.floor(Date.now() / 1000)) {
    return NextResponse.next({ request: { headers: requestHeaders } });
  }
  const refreshed = await refreshSession(session);
  // A failed refresh may only mean a parallel request already rotated the token (rotation with
  // reuse 0). Do not clear cookies here, or a late Set-Cookie could wipe the winner's session;
  // re-authenticate instead (the IdP's SSO session makes this silent when still valid).
  if (!refreshed) return login();
  // Make the new cookies visible to this request's rendering and persist them in the browser.
  await writeSession(
    {
      get: (n) => req.cookies.get(n),
      set: (n, v) => req.cookies.set(n, v),
      delete: (n) => req.cookies.delete(n),
    },
    refreshed,
  );
  requestHeaders.set('cookie', req.cookies.toString());
  const res = NextResponse.next({ request: { headers: requestHeaders } });
  await writeSession(res.cookies, refreshed);
  return res;
}

export const config = {
  matcher: ['/((?!auth/|signed-out|_next/|favicon.ico|sw.js).*)'],
};
