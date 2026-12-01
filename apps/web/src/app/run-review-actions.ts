'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { AgentRun } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

/** Asks another AI employee for an independent, read-only review of a finished run (ADR-0197). */
export async function requestReviewAction(
  tenantId: string,
  runId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const agentId = text(fd, 'agentId');
  const r = await api(AgentRun, `/v1/agent-runs/${encodeURIComponent(runId)}/reviews`, {
    method: 'POST',
    body: { agentId },
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey') || randomUUID(),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, { agentId });
  revalidatePath(`/t/${tenantId}/run/${runId}`);
  return {
    nextKey: randomUUID(),
    done: `Review requested from ${r.data.agentName}. It reads only the published change and reports findings.`,
  };
}
