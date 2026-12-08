'use server';

import { randomUUID } from 'node:crypto';
import { redirect, unstable_rethrow } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import {
  AssistantAvatar,
  AssistantDuplicateReceipt,
  AssistantSettings,
  AssistantSettingsList,
  ResolvedPickerDefaults,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';
import { installedHref, readChoice, readSuggestions } from './model';

const NO_ANSWER =
  'No answer came back, so the change may already be saved. Reload the page to see what is true before trying again.';

function refresh(tenantId: string, companyId: string) {
  revalidatePath(`/t/${tenantId}/c/${companyId}/agents/installed`);
  revalidatePath(`/t/${tenantId}/c/${companyId}/agents`);
  revalidatePath(`/t/${tenantId}/c/${companyId}/cowork`);
}

/**
 * ADR-0222: save one assistant's shared settings (avatar or emoji, shown in pickers, suggestions)
 * against the settings revision the page showed. A stale revision saves nothing; the page is
 * read again so the person compares before retrying.
 */
export async function saveSettingsAction(
  tenantId: string,
  companyId: string,
  agentId: string,
  revision: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const suggestions = readSuggestions(fd);
  const values: Record<string, string> = {
    avatar: text(fd, 'avatar'),
    emoji: text(fd, 'emoji'),
    enabled: text(fd, 'enabled'),
    ...Object.fromEntries(suggestions.map((s, i) => [`suggestion-${i}`, s])),
  };
  const avatar = AssistantAvatar.safeParse(text(fd, 'avatar'));
  if (!avatar.success) return { fieldErrors: { avatar: 'Choose one of the avatars.' }, values };
  const body = {
    avatar: avatar.data,
    emoji: text(fd, 'emoji').trim() || null,
    suggestions,
    // ActionForm checkboxes submit value="true" (components/action-form.tsx).
    enabled: fd.get('enabled') === 'true',
  };
  let r;
  try {
    r = await api(
      AssistantSettings,
      `/v1/agents/${encodeURIComponent(agentId)}/assistant-settings`,
      {
        method: 'PATCH',
        body,
        tenantId,
        ifMatch: revision,
        canWriteCookies: true,
      },
    );
  } catch (e) {
    unstable_rethrow(e);
    return { error: NO_ANSWER, values };
  }
  if (!r.ok) {
    refresh(tenantId, companyId);
    if (r.status === 412)
      return {
        error:
          'Someone changed these settings since you opened them. The page now shows the current settings; review them and save again.',
        values,
      };
    const state = fromProblem(r.problem, values);
    // Suggestion paths are `suggestions.N`; show them on the matching field.
    for (const e of r.problem.errors ?? [])
      if (e.path.startsWith('suggestions.'))
        state.fieldErrors = {
          ...state.fieldErrors,
          [`suggestion-${e.path.split('.')[1]}`]: e.message,
        };
    return state;
  }
  refresh(tenantId, companyId);
  return { done: `Saved ${r.data.name}’s settings (revision ${r.data.revision}).` };
}

export type OrderResult =
  | { ok: true; revision: number; agentIds: string[] }
  | { ok: false; stale: boolean; error: string; revision?: number; agentIds?: string[] };

/** ADR-0222: save the company's picker order against the order revision the page showed. */
export async function saveOrderAction(
  tenantId: string,
  companyId: string,
  revision: number,
  agentIds: string[],
): Promise<OrderResult> {
  let r;
  try {
    r = await api(
      AssistantSettingsList,
      `/v1/companies/${encodeURIComponent(companyId)}/assistant-order`,
      { method: 'PUT', body: { revision, agentIds }, tenantId, canWriteCookies: true },
    );
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, stale: false, error: NO_ANSWER };
  }
  refresh(tenantId, companyId);
  if (r.ok)
    return {
      ok: true,
      revision: r.data.orderRevision,
      agentIds: r.data.items.map((i) => i.agentId),
    };
  if (r.status === 412) {
    const now = await api(
      AssistantSettingsList,
      `/v1/companies/${encodeURIComponent(companyId)}/assistant-settings`,
      { tenantId },
    ).catch(() => null);
    return {
      ok: false,
      stale: true,
      error: r.problem.detail ?? 'The order changed since you loaded it. Nothing moved.',
      ...(now?.ok
        ? { revision: now.data.orderRevision, agentIds: now.data.items.map((i) => i.agentId) }
        : {}),
    };
  }
  return { ok: false, stale: false, error: r.problem.detail ?? 'The order was not saved.' };
}

/**
 * ADR-0222: duplicate one installed assistant from the revision the person reviewed. A request
 * with no answer keeps its idempotency key, so sending it again returns the same copy.
 */
export async function duplicateAction(
  tenantId: string,
  companyId: string,
  agentId: string,
  reviewed: { sourceRevision: number; sourceSettingsRevision: number },
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { name: text(fd, 'name'), slug: text(fd, 'slug') };
  let r;
  try {
    r = await api(
      AssistantDuplicateReceipt,
      `/v1/agents/${encodeURIComponent(agentId)}/duplicates`,
      {
        method: 'POST',
        body: { ...reviewed, name: values.name.trim(), slug: values.slug.trim() },
        tenantId,
        idempotencyKey: text(fd, 'idempotencyKey'),
        canWriteCookies: true,
      },
    );
  } catch (e) {
    unstable_rethrow(e);
    return {
      error:
        'No answer came back, so the copy may already exist. Submit again: the same request is sent, and at most one copy is made.',
      values,
    };
  }
  if (!r.ok) {
    refresh(tenantId, companyId);
    if (r.status === 412)
      return {
        error: `${r.problem.detail} The page now shows the current version.`,
        values,
        nextKey: randomUUID(),
      };
    return { ...fromProblem(r.problem, values), nextKey: randomUUID() };
  }
  refresh(tenantId, companyId);
  redirect(
    `${installedHref(tenantId, companyId, { agent: r.data.agent.id })}&duplicated=${encodeURIComponent(agentId)}#assistant`,
  );
}

/** ADR-0222: save the person's own remembered defaults for one employee and destination. */
export async function saveDefaultsAction(
  tenantId: string,
  companyId: string,
  target: { agentId: string; projectId: string | null; revision: number },
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    model: text(fd, 'model'),
    permission: text(fd, 'permission'),
    reasoning: text(fd, 'reasoning'),
  };
  const model = readChoice(values.model);
  const permission = readChoice(values.permission);
  const reasoning = readChoice(values.reasoning);
  if (!model || !permission || !reasoning)
    return { error: 'This form is out of date. Reload the page and choose again.', values };
  let r;
  try {
    r = await api(
      ResolvedPickerDefaults,
      `/v1/companies/${encodeURIComponent(companyId)}/assistant-defaults`,
      {
        method: 'PUT',
        body: { ...target, model, permission, reasoning },
        tenantId,
        canWriteCookies: true,
      },
    );
  } catch (e) {
    unstable_rethrow(e);
    return { error: NO_ANSWER, values };
  }
  revalidatePath(`/t/${tenantId}/c/${companyId}/agents/installed`);
  if (!r.ok) {
    if (r.status === 412)
      return {
        error: `${r.problem.detail} The page now shows what is saved.`,
        values,
      };
    return fromProblem(r.problem, values);
  }
  return { done: 'Saved your defaults. They are checked again each time you use them.' };
}
