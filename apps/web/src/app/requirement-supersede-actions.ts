'use server';

import { revalidatePath } from 'next/cache';
import { RequirementSupersedeResult } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

const STALE =
  'This requirement changed since you opened it. The page shows the current version; review it and try again.';

/**
 * ADR-0111: replace a requirement with a new draft successor, or drop it, with a reason. One
 * version-checked request; the API creates the successor and supersedes this one together.
 */
export async function supersedeRequirementAction(
  tenantId: string,
  requirementId: string,
  version: number,
  kind: 'replace' | 'drop',
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values: Record<string, string> = { reason: text(fd, 'reason') };
  if (kind === 'replace') {
    values.statement = text(fd, 'statement');
    values.rationale = text(fd, 'rationale');
  }
  const r = await api(
    RequirementSupersedeResult,
    `/v1/requirements/${encodeURIComponent(requirementId)}/supersede`,
    {
      method: 'POST',
      body: { kind, ...values },
      tenantId,
      ifMatch: version,
      ...(text(fd, 'idempotencyKey') ? { idempotencyKey: text(fd, 'idempotencyKey') } : {}),
      canWriteCookies: true,
    },
  );
  revalidatePath(`/t/${tenantId}/r/${requirementId}`);
  if (!r.ok) return r.status === 412 ? { error: STALE, values } : fromProblem(r.problem, values);
  const { requirement, successor } = r.data;
  revalidatePath(`/t/${tenantId}/p/${requirement.projectId}`);
  return {
    done: successor
      ? `Replaced ${requirement.key} with ${successor.key}, a new draft to agree.`
      : `Dropped ${requirement.key}.`,
  };
}
