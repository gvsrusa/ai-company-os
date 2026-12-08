'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { redirect, unstable_rethrow } from 'next/navigation';
import type { z } from 'zod';
import { SkillRegistryIntake } from '@aicos/contracts';
import { api, type ApiResult } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { intakeHref } from './intake-model';
import { registryProblem } from './registry-model';

const NO_ANSWER =
  'No answer came back, so the import may already be staged. Reload the page to see what is true before trying again.';

/**
 * Cowork 25 (ADR-0234): download one listed version, bound to the digest the page showed, and
 * open its local review (the 06b intake). Nothing is installed here.
 */
export async function importRegistryAction(
  tenantId: string,
  companyId: string,
  reviewed: { package: string; version: string; downloadDigest: string },
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  let r: ApiResult<z.infer<typeof SkillRegistryIntake>>;
  try {
    r = await api(
      SkillRegistryIntake,
      `/v1/companies/${encodeURIComponent(companyId)}/skill-registry/intakes`,
      {
        method: 'POST',
        body: reviewed,
        tenantId,
        idempotencyKey: text(fd, 'idempotencyKey') || randomUUID(),
        canWriteCookies: true,
      },
    );
  } catch (e) {
    unstable_rethrow(e);
    return { error: NO_ANSWER };
  }
  if (!r.ok) {
    revalidatePath(`/t/${tenantId}/c/${companyId}/agents/skills`);
    const state = fromProblem(r.problem, {});
    return { ...state, error: registryProblem(r.problem.code, state.error ?? r.problem.detail) };
  }
  redirect(intakeHref(tenantId, companyId, { intake: r.data.intake.id }, 'intake'));
}
