'use server';

import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';
import { ModelKeyBatch, ModelKeyGroup } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { DISPOSITION_WORD, referenceLines } from './key-groups';

const enc = encodeURIComponent;
const page = (tenantId: string, companyId: string) => `/t/${tenantId}/c/${companyId}/agents/models`;

/** Saves the ordered references of one endpoint's key group as a new revision (Cowork 08b). */
export async function saveKeyGroupAction(
  tenantId: string,
  companyId: string,
  endpointId: string,
  expectedRevision: number,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const refs = referenceLines(text(fd, 'references'));
  const disabled = new Set(fd.getAll('disabled').map(String));
  const values = { references: text(fd, 'references') };
  if (refs.length === 0)
    return {
      error: 'Add at least one reference.',
      fieldErrors: { references: 'One vault:NAME per line.' },
      values,
    };
  const r = await api(
    ModelKeyGroup,
    `/v1/companies/${enc(companyId)}/model-key-groups/${enc(endpointId)}`,
    {
      method: 'PUT',
      body: {
        expectedRevision,
        members: refs.map((credentialRef) => ({
          credentialRef,
          enabled: !disabled.has(credentialRef),
        })),
      },
      tenantId,
      canWriteCookies: true,
    },
  );
  revalidatePath(page(tenantId, companyId));
  if (r.ok)
    return { done: `Saved revision ${r.data.revision} with ${r.data.members.length} references.` };
  if (r.status === 412)
    return {
      error: `${r.problem.detail ?? 'The key group changed since this page was loaded.'} Nothing was saved.`,
    };
  return fromProblem(r.problem, values);
}

export type ReviewedBatch = {
  kind: 'discover' | 'testOne' | 'testAll' | 'rotate';
  groupRevision: number;
  endpointVersion: number;
  policyVersion: number;
  /** The total shown per model; discovery is always 0. */
  totals: Record<string, number>;
};

/** Sends one reviewed batch against the revisions and the total maximum the dialog showed. */
export async function runKeyBatchAction(
  tenantId: string,
  companyId: string,
  endpointId: string,
  reviewed: ReviewedBatch,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const model = reviewed.kind === 'discover' ? null : text(fd, 'model') || null;
  const positionText = text(fd, 'position');
  const position =
    reviewed.kind === 'testAll' || reviewed.kind === 'rotate' || !positionText
      ? null
      : Number(positionText);
  if (reviewed.kind !== 'discover' && (!model || !(model in reviewed.totals)))
    return {
      error: 'Choose a model the policy allows.',
      fieldErrors: { model: 'Choose a model.' },
    };
  const key = text(fd, 'idempotencyKey');
  let r;
  try {
    r = await api(
      ModelKeyBatch,
      `/v1/companies/${enc(companyId)}/model-key-groups/${enc(endpointId)}/batches`,
      {
        method: 'POST',
        body: {
          kind: reviewed.kind,
          groupRevision: reviewed.groupRevision,
          endpointVersion: reviewed.endpointVersion,
          policyVersion: reviewed.policyVersion,
          model,
          position,
          maxTotalChargeMicros: model ? reviewed.totals[model] : 0,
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
        'No answer came back. The check may still have been recorded: reload before trying again; nothing is sent twice for the same submission.',
    };
  }
  revalidatePath(page(tenantId, companyId));
  if (r.ok) {
    const lines = r.data.attempts.map(
      (a) =>
        `#${a.position} ${a.credentialRef}: ${a.disposition ? DISPOSITION_WORD[a.disposition] : 'outcome unknown'}`,
    );
    const head =
      r.data.result === 'exhausted'
        ? 'No reference answered.'
        : r.data.result === 'stopped'
          ? 'Stopped: an outcome was not a definitive rejection, so no other reference was tried.'
          : r.data.result === null
            ? 'This check was already claimed; its outcome is shown below.'
            : 'Recorded.';
    return { done: `${head} ${lines.join('; ')}` };
  }
  if (r.status === 412)
    return {
      error: `${r.problem.detail ?? 'Something changed since this page was loaded.'} Nothing was sent.`,
    };
  return fromProblem(r.problem, {});
}
