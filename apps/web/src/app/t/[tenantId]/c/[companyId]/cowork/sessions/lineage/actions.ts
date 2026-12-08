'use server';

import { revalidatePath } from 'next/cache';
import { redirect, unstable_rethrow } from 'next/navigation';
import {
  DisclosureCreated,
  DisclosurePreview,
  ForkCreated,
  type DisclosureCreate,
  type ForkCreate,
} from '@aicos/contracts';
import { api, type ApiResult } from '@/server/api';
import { failure } from './model';

/**
 * Cowork 14f (ADR-0244): the BFF calls of fork and @@ disclosure. Each returns plain data or a
 * sentence for the person; the API reviews every authorization again at confirmation.
 */
export type Outcome<T> = { ok: true; data: T } | { ok: false; status: number; error: string };

const s$ = (sessionId: string) => `/v1/cowork-sessions/${encodeURIComponent(sessionId)}`;
const NO_ANSWER =
  'No answer came back. Nothing you wrote is lost; try again (the same confirmation never runs twice).';

async function call<T>(run: () => Promise<ApiResult<T>>): Promise<Outcome<T>> {
  try {
    const r = await run();
    return r.ok
      ? { ok: true, data: r.data }
      : { ok: false, status: r.status, error: failure(r.status, r.problem.code, r.problem.detail) };
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, status: 0, error: NO_ANSWER };
  }
}

/** Creates the private fork exactly as reviewed, then opens it. */
export async function forkAction(
  tenantId: string,
  companyId: string,
  sessionId: string,
  body: ForkCreate,
): Promise<Outcome<never>> {
  const r = await call(() =>
    api(ForkCreated, `${s$(sessionId)}/forks`, {
      method: 'POST',
      body,
      tenantId,
      canWriteCookies: true,
    }),
  );
  if (!r.ok) return r;
  const base = `/t/${tenantId}/c/${companyId}/cowork/sessions`;
  revalidatePath(base, 'layout');
  redirect(`${base}/${encodeURIComponent(r.data.session.id)}`);
}

/** Shows exactly what would be shared and with whom. Writes nothing. */
export async function previewDisclosureAction(
  tenantId: string,
  sessionId: string,
  body: { messageId: string; excerpt: string; destination: { kind: 'session'; sessionId: string } },
): Promise<Outcome<DisclosurePreview>> {
  return call(() =>
    api(DisclosurePreview, `${s$(sessionId)}/disclosures/preview`, {
      method: 'POST',
      body,
      tenantId,
      canWriteCookies: true,
    }),
  );
}

/** Delivers the reviewed excerpt once. */
export async function discloseAction(
  tenantId: string,
  companyId: string,
  sessionId: string,
  body: DisclosureCreate,
): Promise<Outcome<DisclosureCreated>> {
  const r = await call(() =>
    api(DisclosureCreated, `${s$(sessionId)}/disclosures`, {
      method: 'POST',
      body,
      tenantId,
      canWriteCookies: true,
    }),
  );
  if (r.ok) revalidatePath(`/t/${tenantId}/c/${companyId}/cowork/sessions`, 'layout');
  return r;
}
