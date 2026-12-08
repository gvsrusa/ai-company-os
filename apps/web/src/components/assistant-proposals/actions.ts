'use server';

import { randomUUID } from 'node:crypto';
import { redirect, unstable_rethrow } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import {
  ASSISTANT_PROPOSAL_HEADERS,
  AssistantProposal,
  AssistantSettings,
  ResolvedPickerDefaults,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { fieldAnchor, settingsBody } from './model';

/**
 * Cowork 05c (ADR-0240): propose, apply, reject and refresh a contextual proposal. Applying calls
 * the editor's ordinary writer with the proposal and its digest; the writer re-resolves the
 * target and records the application in its own transaction.
 */
const NO_ANSWER =
  'No answer came back, so the change may already be saved. Reload the page to see what is true before trying again.';

const base = (tenantId: string, companyId: string) =>
  `/t/${tenantId}/c/${companyId}/agents/installed`;
const proposalHref = (tenantId: string, companyId: string, agentId: string, id: string) =>
  `${base(tenantId, companyId)}?agent=${encodeURIComponent(agentId)}&proposal=${encodeURIComponent(id)}#proposal`;

export type ProposeTarget =
  | { type: 'assistantSettings'; agentId: string }
  | { type: 'pickerDefaults'; agentId: string; projectId: string | null };

/** Read the proposed values from the form: only fields that differ from what is shown now. */
function readChanges(fd: FormData, current: Record<string, unknown>) {
  const changes: Record<string, unknown> = {};
  const avatar = text(fd, 'avatar');
  if (avatar && avatar !== current.avatar) changes.avatar = avatar;
  if (fd.has('emoji')) {
    const emoji = text(fd, 'emoji').trim() || null;
    if (emoji !== (current.emoji ?? null)) changes.emoji = emoji;
  }
  if (fd.has('suggestions')) {
    const list = text(fd, 'suggestions')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    if (JSON.stringify(list) !== JSON.stringify(current.suggestions ?? []))
      changes.suggestions = list;
  }
  for (const k of ['model', 'reasoning'] as const) {
    const raw = text(fd, k);
    if (!raw) continue;
    const c =
      raw === 'lastUsed'
        ? { mode: 'lastUsed' }
        : { mode: 'fixed', value: raw.replace(/^fixed:/, '') };
    if (JSON.stringify(c) !== JSON.stringify(current[k])) changes[k] = c;
  }
  return changes;
}

export async function proposeAction(
  tenantId: string,
  companyId: string,
  target: ProposeTarget,
  baseRevision: number,
  originField: string,
  current: Record<string, unknown>,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values: Record<string, string> = {};
  for (const [k, v] of fd.entries()) if (typeof v === 'string') values[k] = v;
  const changes = readChanges(fd, current);
  if (Object.keys(changes).length === 0)
    return {
      error: 'Nothing differs from the current values, so there is nothing to propose.',
      values,
    };
  let r;
  try {
    r = await api(
      AssistantProposal,
      `/v1/companies/${encodeURIComponent(companyId)}/assistant-proposals`,
      {
        method: 'POST',
        body: { target, baseRevision, changes, originField },
        tenantId,
        idempotencyKey: text(fd, 'idempotencyKey') || randomUUID(),
        canWriteCookies: true,
      },
    );
  } catch (e) {
    unstable_rethrow(e);
    return { error: NO_ANSWER, values };
  }
  if (!r.ok) {
    revalidatePath(base(tenantId, companyId));
    if (r.status === 412)
      return {
        error: `${r.problem.detail ?? 'The record changed.'} The page now shows the current values.`,
        values,
        nextKey: randomUUID(),
      };
    return { ...fromProblem(r.problem, values), nextKey: randomUUID() };
  }
  redirect(proposalHref(tenantId, companyId, target.agentId, r.data.id));
}

/** Apply through the destination writer, bound to the reviewed proposal and digest. */
export async function applyProposalAction(
  tenantId: string,
  companyId: string,
  p: AssistantProposal,
  _s: FormState,
  _fd: FormData,
): Promise<FormState> {
  const headers = {
    [ASSISTANT_PROPOSAL_HEADERS.id]: p.id,
    [ASSISTANT_PROPOSAL_HEADERS.digest]: p.digest,
  };
  let r;
  try {
    if (p.target.type === 'assistantSettings') {
      r = await api(
        AssistantSettings,
        `/v1/agents/${encodeURIComponent(p.target.agentId)}/assistant-settings`,
        {
          method: 'PATCH',
          body: settingsBody(p),
          tenantId,
          ifMatch: p.baseRevision,
          headers,
          canWriteCookies: true,
        },
      );
    } else {
      const now = p.review.currentValues;
      const after = settingsBody(p);
      r = await api(
        ResolvedPickerDefaults,
        `/v1/companies/${encodeURIComponent(companyId)}/assistant-defaults`,
        {
          method: 'PUT',
          body: {
            agentId: p.target.agentId,
            projectId: p.target.projectId,
            revision: p.baseRevision,
            model: after.model ?? now.model,
            permission: now.permission,
            reasoning: after.reasoning ?? now.reasoning,
          },
          tenantId,
          headers,
          canWriteCookies: true,
        },
      );
    }
  } catch (e) {
    unstable_rethrow(e);
    return { error: NO_ANSWER };
  }
  revalidatePath(base(tenantId, companyId));
  if (!r.ok) {
    if (r.status === 412 || r.status === 409)
      return {
        error: `${r.problem.detail ?? 'The record changed.'} Nothing was saved; the proposal below shows what is true now.`,
      };
    return fromProblem(r.problem, {});
  }
  const project = p.target.projectId ? `&project=${encodeURIComponent(p.target.projectId)}` : '';
  redirect(
    `${base(tenantId, companyId)}?agent=${encodeURIComponent(p.target.agentId)}${project}&applied=${encodeURIComponent(p.id)}#${fieldAnchor(p.originField)}`,
  );
}

export async function rejectProposalAction(
  tenantId: string,
  companyId: string,
  p: AssistantProposal,
  _s: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { reason: text(fd, 'reason') };
  let r;
  try {
    r = await api(
      AssistantProposal,
      `/v1/companies/${encodeURIComponent(companyId)}/assistant-proposals/${encodeURIComponent(p.id)}/reject`,
      {
        method: 'POST',
        body: values.reason.trim() ? { reason: values.reason.trim() } : {},
        tenantId,
        canWriteCookies: true,
      },
    );
  } catch (e) {
    unstable_rethrow(e);
    return { error: NO_ANSWER, values };
  }
  revalidatePath(base(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, values);
  return {
    done: 'Rejected. The settings were not changed; the proposal stays here for reference.',
  };
}

export async function refreshProposalAction(
  tenantId: string,
  companyId: string,
  p: AssistantProposal,
  _s: FormState,
  _fd: FormData,
): Promise<FormState> {
  let r;
  try {
    r = await api(
      AssistantProposal,
      `/v1/companies/${encodeURIComponent(companyId)}/assistant-proposals/${encodeURIComponent(p.id)}/refresh`,
      { method: 'POST', body: {}, tenantId, canWriteCookies: true },
    );
  } catch (e) {
    unstable_rethrow(e);
    return { error: NO_ANSWER };
  }
  revalidatePath(base(tenantId, companyId));
  if (!r.ok) return fromProblem(r.problem, {});
  redirect(proposalHref(tenantId, companyId, p.target.agentId, r.data.id));
}
