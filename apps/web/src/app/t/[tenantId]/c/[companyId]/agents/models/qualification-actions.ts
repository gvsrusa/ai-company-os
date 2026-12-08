'use server';

import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';
import { ModelCapabilityDeclaration, ModelQualificationResult } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { outcomeText } from './qualification';

const enc = encodeURIComponent;
const page = (tenantId: string, companyId: string) => `/t/${tenantId}/c/${companyId}/agents/models`;

export type Reviewed = {
  route: string;
  operation: 'chat' | 'toolCall' | 'imageInput';
  declarationRevision: number | null;
  endpointVersion: number | null;
  policyVersion: number;
  maxChargeMicros: number;
};

/**
 * Qualifies one operation of one route (Cowork 08) against the revisions and the maximum charge
 * the dialog showed. The API checks every one of them again; a 412 sends nothing.
 */
export async function qualifyAction(
  tenantId: string,
  companyId: string,
  reviewed: Reviewed,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const reasoning = text(fd, 'reasoning');
  const key = text(fd, 'idempotencyKey');
  let r;
  try {
    r = await api(
      ModelQualificationResult,
      `/v1/companies/${enc(companyId)}/model-qualifications`,
      {
        method: 'POST',
        body: {
          ...reviewed,
          reasoning: reasoning ? reasoning : null,
          location: { kind: 'platform' },
        },
        tenantId,
        ...(key ? { idempotencyKey: key } : {}),
        canWriteCookies: true,
      },
    );
  } catch (e) {
    unstable_rethrow(e);
    return {
      error:
        'No answer came back from the qualification. Its result may still have been recorded: reload before trying again.',
    };
  }
  revalidatePath(page(tenantId, companyId));
  if (r.ok) return { done: `Recorded. ${outcomeText(r.data)}` };
  if (r.status === 412)
    return {
      error: `${r.problem.detail ?? 'Something changed since this page was loaded.'} Nothing was sent.`,
    };
  return fromProblem(r.problem, {});
}

/** Declares a route's capabilities as a new revision (owner/admin). */
export async function declareCapabilityAction(
  tenantId: string,
  companyId: string,
  route: string,
  expectedRevision: number,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const modalities = [
    'text',
    ...fd
      .getAll('inputModalities')
      .map(String)
      .filter((m) => m !== 'text'),
  ];
  const reasoningMode = text(fd, 'reasoningMode');
  const levels = fd.getAll('reasoningLevels').map(String);
  const context = Number(text(fd, 'contextLimitTokens') || '0');
  const values = { reasoningMode, contextLimitTokens: String(context) };
  if (reasoningMode === 'declared' && levels.length === 0)
    return {
      error: 'Choose at least one reasoning value, or say the model has no reasoning control.',
      fieldErrors: { reasoningLevels: 'Choose at least one value.' },
      values,
    };
  const r = await api(
    ModelCapabilityDeclaration,
    `/v1/companies/${enc(companyId)}/model-capabilities`,
    {
      method: 'POST',
      body: {
        route,
        expectedRevision,
        inputModalities: modalities,
        reasoningLevels:
          reasoningMode === 'unknown' ? null : reasoningMode === 'none' ? [] : levels,
        contextLimitTokens: context > 0 ? context : null,
      },
      tenantId,
      canWriteCookies: true,
    },
  );
  revalidatePath(page(tenantId, companyId));
  if (r.ok)
    return {
      done: `Declared revision ${r.data.revision}. Earlier qualifications of ${route} no longer count; qualify each operation again.`,
    };
  if (r.status === 412)
    return {
      error: `${r.problem.detail ?? 'The declaration changed since this page was loaded.'} Nothing was saved.`,
    };
  return fromProblem(r.problem, values);
}
