'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import {
  Connection,
  McpIntakeApplyReceipt,
  McpIntakeReview,
  McpOAuthState,
  McpRevocationResult,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { webEnv } from '@/server/env';
import { fromProblem, text, type FormState } from '@/server/forms';
import { OAUTH_COOKIE, stateOf } from './intake-model';

/**
 * Cowork 07c (ADR-0224) actions. Previews parse definitions on the server as data; apply confirms
 * the reviewed digest; OAuth starts are connection-bound and return to the same candidate; the
 * transport test reuses connection verification. Nothing here holds a token.
 */
const page = (t: string, c: string) => `/t/${t}/c/${c}/integrations/mcp/intake`;
const enc = encodeURIComponent;

export async function previewJsonAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const document = text(fd, 'document');
  const r = await api(McpIntakeReview, `/v1/companies/${enc(companyId)}/mcp-intake/preview`, {
    method: 'POST',
    body: { source: 'json', document },
    tenantId,
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, { document });
  redirect(`${page(tenantId, companyId)}?review=${r.data.id}#manifest`);
}

export async function previewDetectedAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(McpIntakeReview, `/v1/companies/${enc(companyId)}/mcp-intake/preview`, {
    method: 'POST',
    body: {
      source: 'installation',
      poolId: text(fd, 'poolId'),
      installationId: text(fd, 'installationId'),
    },
    tenantId,
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, {});
  redirect(`${page(tenantId, companyId)}?review=${r.data.id}#manifest`);
}

export async function applyAction(
  tenantId: string,
  companyId: string,
  reviewId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const keys = fd.getAll('keys').filter((x): x is string => typeof x === 'string');
  if (keys.length === 0) {
    return { fieldErrors: { keys: 'Choose at least one server to import.' } };
  }
  const r = await api(
    McpIntakeApplyReceipt,
    `/v1/companies/${enc(companyId)}/mcp-intake/${enc(reviewId)}/apply`,
    { method: 'POST', body: { digest: text(fd, 'digest'), keys }, tenantId, canWriteCookies: true },
  );
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, { keys: keys.join(',') });
  const n = r.data.created.length;
  return { done: `Created ${n} connection${n === 1 ? '' : 's'}. Authorize and test each below.` };
}

export async function startOAuthAction(
  tenantId: string,
  companyId: string,
  connectionId: string,
  reviewId: string | null,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const clientId = text(fd, 'clientId').trim();
  const scope = text(fd, 'scope').trim();
  const redirectUri = new URL(
    `/t/${tenantId}/c/${companyId}/integrations/mcp/intake/oauth/callback`,
    webEnv().APP_BASE_URL,
  ).toString();
  const r = await api(McpOAuthState, `/v1/connections/${enc(connectionId)}/oauth/start`, {
    method: 'POST',
    body: { clientId, redirectUri, reviewId, ...(scope ? { scope } : {}) },
    tenantId,
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, { clientId, scope });
  const state = stateOf(r.data.authorizationUrl);
  if (!state) return { error: 'The authorization server address is not usable. Nothing started.' };
  // Routes the browser's return to this connection; the API checks the state itself.
  (await cookies()).set(
    OAUTH_COOKIE,
    JSON.stringify({ connectionId, reviewId, attemptId: r.data.attemptId }),
    {
      httpOnly: true,
      sameSite: 'lax',
      secure: webEnv().APP_BASE_URL.startsWith('https://'),
      path: `/t/${tenantId}/c/${companyId}/integrations/mcp/intake/oauth`,
      maxAge: 15 * 60,
    },
  );
  redirect(r.data.authorizationUrl);
}

export async function testTransportAction(
  tenantId: string,
  companyId: string,
  connectionId: string,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(Connection, `/v1/connections/${enc(connectionId)}/verify`, {
    method: 'POST',
    body: {},
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, {});
  return r.data.status === 'active'
    ? { done: `Reached the server; it lists ${r.data.tools.length} tool(s).` }
    : { error: `The transport test failed${r.data.lastError ? `: ${r.data.lastError}` : '.'}` };
}

export async function revokeOAuthAction(
  tenantId: string,
  companyId: string,
  connectionId: string,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const r = await api(McpRevocationResult, `/v1/connections/${enc(connectionId)}/oauth/revoke`, {
    method: 'POST',
    body: {},
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(page(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, {});
  return r.data.providerDisposition === 'failed'
    ? {
        error:
          'Revoked here: the connection can no longer be used. The provider did not confirm revocation; revoke again to retry.',
      }
    : { done: 'Revoked. The next use of this connection is refused.' };
}
