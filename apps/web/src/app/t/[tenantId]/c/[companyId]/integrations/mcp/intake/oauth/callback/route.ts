import { cookies } from 'next/headers';
import { NextResponse, type NextRequest } from 'next/server';
import { McpOAuthGranted } from '@aicos/contracts';
import { api } from '@/server/api';
import { webEnv } from '@/server/env';
import { OAUTH_COOKIE, OAuthCookie, isUuid, returnHref } from '../../intake-model';

/**
 * Cowork 07c (ADR-0224): where the authorization server returns the browser. The short-lived
 * cookie only says which connection the person was authorizing; the API checks the state's
 * binding (actor, tenant, connection, issuer, redirect, expiry, single use) and current authority
 * itself, exchanges the code and stores the token. The page never sees a code or a token.
 */
export async function GET(
  req: NextRequest,
  ctx: { params: Promise<{ tenantId: string; companyId: string }> },
): Promise<NextResponse> {
  const { tenantId, companyId } = await ctx.params;
  const base = webEnv().APP_BASE_URL;
  const intake = `/t/${tenantId}/c/${companyId}/integrations/mcp/intake`;
  const jar = await cookies();
  const raw = jar.get(OAUTH_COOKIE)?.value;
  jar.delete({ name: OAUTH_COOKIE, path: `${intake}/oauth` });
  let bound: ReturnType<typeof OAuthCookie.parse> | null = null;
  try {
    bound = raw ? OAuthCookie.parse(JSON.parse(raw)) : null;
  } catch {
    bound = null;
  }
  if (!bound || !isUuid(tenantId) || !isUuid(companyId)) {
    return NextResponse.redirect(new URL(`${intake}?oauth=mcp_oauth_state_invalid`, base));
  }
  const p = req.nextUrl.searchParams;
  const state = p.get('state');
  const code = p.get('code');
  const error = p.get('error');
  const iss = p.get('iss');
  const back = (result: string, review = bound.reviewId) =>
    NextResponse.redirect(new URL(returnHref(intake, review, bound.connectionId, result), base));
  if (!state || (!code && !error)) return back('missing');
  const r = await api(
    McpOAuthGranted,
    `/v1/connections/${encodeURIComponent(bound.connectionId)}/oauth/callback`,
    {
      method: 'POST',
      body: {
        state,
        ...(code ? { code } : { error: error ?? 'error' }),
        ...(iss ? { iss } : {}),
      },
      tenantId,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return back(r.problem.code ?? 'failed');
  return back('granted', r.data.reviewId ?? bound.reviewId);
}
