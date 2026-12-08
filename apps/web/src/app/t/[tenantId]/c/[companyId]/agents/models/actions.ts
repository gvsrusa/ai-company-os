'use server';

import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';
import { Agent, ExecutionPolicy, ModelRouteVerificationResult } from '@aicos/contracts';
import { createEndpointAction } from '@/app/runtime-actions';
import { updateEndpointAction } from '@/app/admin-actions';
import { api } from '@/server/api';
import { fromProblem, STALE, text, type FormState } from '@/server/forms';

const enc = encodeURIComponent;
const page = (tenantId: string, companyId: string) => `/t/${tenantId}/c/${companyId}/agents/models`;
const refresh = (tenantId: string, companyId: string) => {
  revalidatePath(page(tenantId, companyId));
  revalidatePath(`/t/${tenantId}/c/${companyId}/agents`);
};

export type VerifyState = {
  result?: ModelRouteVerificationResult;
  error?: string;
  /** A reviewed version changed: the page must be read again before checking. */
  stale?: boolean;
};

/**
 * Runs one route check (Cowork 07a) for the revisions the page showed. The API checks the caller
 * and every reviewed version again; a 412 checks nothing and sends nothing.
 */
export async function verifyRouteAction(
  tenantId: string,
  companyId: string,
  reviewed: {
    agentId: string;
    agentVersion: number;
    route: string;
    policyVersion: number;
    endpointVersion: number | null;
  },
  _prev: VerifyState,
  _fd: FormData,
): Promise<VerifyState> {
  let r;
  try {
    r = await api(
      ModelRouteVerificationResult,
      `/v1/companies/${enc(companyId)}/model-route-verifications`,
      { method: 'POST', body: reviewed, tenantId, canWriteCookies: true },
    );
  } catch (e) {
    unstable_rethrow(e);
    return { error: 'No answer came back from the check. Nothing was generated; try again.' };
  }
  revalidatePath(page(tenantId, companyId));
  if (r.ok) return { result: r.data };
  if (r.status === 412)
    return {
      stale: true,
      error: `${r.problem.detail ?? 'Something changed since this page was loaded.'} Nothing was checked.`,
    };
  return { error: fromProblem(r.problem, {}).error ?? r.problem.title };
}

export type OrderResult =
  | { ok: true; version: number; routes: string[] }
  | { ok: false; stale: true; version: number; routes: string[]; error: string }
  | { ok: false; stale: false; error: string };

/**
 * Saves an employee's route order (`PATCH /v1/agents/{id}`, `agent.manage`) against the version
 * the editor started from. On a stale version nothing is saved and the editor keeps its draft.
 */
export async function saveRouteOrderAction(
  tenantId: string,
  companyId: string,
  agentId: string,
  version: number,
  modelRoutes: string[],
): Promise<OrderResult> {
  const r = await api(Agent, `/v1/agents/${enc(agentId)}`, {
    method: 'PATCH',
    body: { modelRoutes },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  refresh(tenantId, companyId);
  if (r.ok) return { ok: true, version: r.data.version, routes: r.data.modelRoutes };
  if (r.status === 412) {
    const now = await api(Agent, `/v1/agents/${enc(agentId)}`, { tenantId, canWriteCookies: true });
    if (now.ok)
      return {
        ok: false,
        stale: true,
        version: now.data.version,
        routes: now.data.modelRoutes,
        error: `This employee changed since you opened the page (now version ${now.data.version}). Your unsaved order is kept; compare it with the current one, then save again.`,
      };
  }
  return { ok: false, stale: false, error: fromProblem(r.problem, {}).error ?? r.problem.title };
}

/**
 * Disables a route by removing it from the execution policy: a version-checked policy change
 * made after the person reviewed which employees it affects. Finished runs are unchanged.
 */
export async function disableRouteAction(
  tenantId: string,
  companyId: string,
  route: string,
  policyVersion: number,
  _p: FormState,
  _fd: FormData,
): Promise<FormState> {
  const path = `/v1/companies/${enc(companyId)}/execution-policy`;
  const now = await api(ExecutionPolicy, path, { tenantId, canWriteCookies: true });
  if (!now.ok) return fromProblem(now.problem, {});
  if (now.data.version !== policyVersion)
    return {
      error: `The execution policy changed after version ${policyVersion} (now ${now.data.version}). Reload to review the employees this change affects, then disable again.`,
    };
  const allowed = now.data.allowedModelRoutes.filter((r) => r !== route);
  if (allowed.length === now.data.allowedModelRoutes.length)
    return { error: `${route} is no longer allowed by the policy; nothing to disable.` };
  if (allowed.length === 0)
    return {
      error:
        'The policy must allow at least one route. Allow another route in the execution policy before disabling this one.',
    };
  const current = {
    allowedTools: now.data.allowedTools,
    maxSteps: now.data.maxSteps,
    maxToolCalls: now.data.maxToolCalls,
    maxTotalTokens: now.data.maxTotalTokens,
    maxDurationSeconds: now.data.maxDurationSeconds,
    maxCostMicros: now.data.maxCostMicros,
    routing: now.data.routing,
    sandboxNetwork: now.data.sandboxNetwork,
  };
  const r = await api(ExecutionPolicy, path, {
    method: 'PUT',
    body: { ...current, allowedModelRoutes: allowed },
    tenantId,
    ifMatch: policyVersion,
    canWriteCookies: true,
  });
  refresh(tenantId, companyId);
  if (!r.ok) return r.status === 412 ? { error: STALE } : fromProblem(r.problem, {});
  return {
    done: `Disabled ${route} (policy version ${r.data.version}). New runs cannot use it; finished runs and their records are unchanged.`,
  };
}

const CONSENT_REQUIRED =
  'Confirm that the provider may keep prompts and completions under its own retention terms, or leave stored completions off.';

/** Adds an endpoint (existing action) once retention consent is explicit for stored completions. */
export async function addEndpointAction(
  tenantId: string,
  companyId: string,
  prev: FormState,
  fd: FormData,
): Promise<FormState> {
  if (fd.get('storeCompletions') === 'true' && text(fd, 'storeConsent') !== 'true')
    return {
      error: CONSENT_REQUIRED,
      fieldErrors: { storeConsent: CONSENT_REQUIRED },
      values: Object.fromEntries(
        [...fd.entries()].filter((e): e is [string, string] => typeof e[1] === 'string'),
      ),
    };
  const r = await createEndpointAction(tenantId, companyId, prev, fd);
  refresh(tenantId, companyId);
  return r;
}

/**
 * Edits an endpoint (existing action, version checked); turning on stored completions needs
 * consent. `wasStored` only shapes this early message: the native API derives the prior setting
 * from the locked row and decides whether an acknowledgement is required (07a).
 */
export async function editEndpointAction(
  tenantId: string,
  companyId: string,
  endpointId: string,
  version: number,
  wasStored: boolean,
  prev: FormState,
  fd: FormData,
): Promise<FormState> {
  if (!wasStored && fd.get('storeCompletions') === 'true' && text(fd, 'storeConsent') !== 'true')
    return {
      error: CONSENT_REQUIRED,
      fieldErrors: { storeConsent: CONSENT_REQUIRED },
    };
  const r = await updateEndpointAction(tenantId, companyId, endpointId, version, prev, fd);
  refresh(tenantId, companyId);
  return r;
}
