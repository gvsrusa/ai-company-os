'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { ProjectSpendTarget } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { parseUsd } from './spend';

/** Sets, changes or clears a project's advisory monthly spend target (ADR-0051). */
export async function setSpendTargetAction(
  tenantId: string,
  projectId: string,
  projectName: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const raw = text(fd, 'monthlyTarget');
  const micros = parseUsd(raw);
  if (micros === undefined)
    return {
      fieldErrors: {
        monthlyTarget:
          'Enter an amount in US dollars, for example 250 or 99.50, or leave it empty.',
      },
      values: { monthlyTarget: raw },
      nextKey: randomUUID(),
    };
  const r = await api(
    ProjectSpendTarget,
    `/v1/projects/${encodeURIComponent(projectId)}/spend-target`,
    {
      method: 'PUT',
      body: { monthlyTargetMicros: micros },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, { monthlyTarget: raw });
  revalidatePath(`/t/${tenantId}/operations`);
  return {
    nextKey: randomUUID(),
    done:
      micros === null
        ? `Removed the monthly target of ${projectName}.`
        : `Saved the monthly target of ${projectName}.`,
  };
}
