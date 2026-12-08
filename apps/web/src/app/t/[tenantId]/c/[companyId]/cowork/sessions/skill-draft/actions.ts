'use server';

import { redirect, unstable_rethrow } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import type { z } from 'zod';
import { SkillChatDraft, SkillChatDraftPreview } from '@aicos/contracts';
import { api, type ApiResult } from '@/server/api';
import { plainMessage } from '@/components/messages';

type Preview = z.infer<typeof SkillChatDraftPreview>;
export type Selection = {
  mode: 'new' | 'revise';
  key: string;
  messages: { messageId: string; redactions: { start: number; end: number }[] }[];
};
export type PickResult =
  | { ok: true; preview: Preview }
  | { ok: false; error: string; issues: { path: string; message: string }[]; stale?: boolean };

const NO_ANSWER =
  'No answer came back. Nothing you selected is lost; try again, or reload the page to see what is true.';

function refusal(r: Extract<ApiResult<unknown>, { ok: false }>): PickResult {
  const issues = (r.problem.errors ?? []).map((e) => ({
    path: e.path,
    message: plainMessage(e.message),
  }));
  if (r.status === 404)
    return {
      ok: false,
      issues,
      error: 'This conversation is no longer available to you. Nothing was saved.',
    };
  if (r.status === 412)
    return {
      ok: false,
      issues,
      stale: true,
      error:
        'The selection changed since you previewed it (a message or the installed version moved). Nothing was saved. Preview it again; your selection is kept.',
    };
  if (r.status === 413)
    return {
      ok: false,
      issues,
      error:
        'The selected text is too large for a skill file. Select fewer or shorter messages, or redact more.',
    };
  return { ok: false, issues, error: r.problem.detail ?? 'The draft could not be previewed.' };
}

/** Shows what a draft from this selection would start with. Writes nothing. */
export async function previewSkillDraftAction(
  tenantId: string,
  sessionId: string,
  selection: Selection,
): Promise<PickResult> {
  let r: ApiResult<Preview>;
  try {
    r = await api(
      SkillChatDraftPreview,
      `/v1/cowork-sessions/${encodeURIComponent(sessionId)}/skill-drafts/preview`,
      { method: 'POST', body: selection, tenantId, canWriteCookies: true },
    );
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, error: NO_ANSWER, issues: [] };
  }
  return r.ok ? { ok: true, preview: r.data } : refusal(r);
}

/** Starts the private draft from exactly the previewed selection, then opens its editor. */
export async function createSkillDraftAction(
  tenantId: string,
  companyId: string,
  sessionId: string,
  selection: Selection,
  selectionDigest: string,
  idempotencyKey: string,
): Promise<PickResult> {
  let r: ApiResult<z.infer<typeof SkillChatDraft>>;
  try {
    r = await api(
      SkillChatDraft,
      `/v1/cowork-sessions/${encodeURIComponent(sessionId)}/skill-drafts`,
      {
        method: 'POST',
        body: { ...selection, selectionDigest },
        tenantId,
        idempotencyKey,
        canWriteCookies: true,
      },
    );
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, error: NO_ANSWER, issues: [] };
  }
  if (!r.ok) return refusal(r);
  const drafts = `/t/${tenantId}/c/${companyId}/agents/skills/chat-drafts`;
  revalidatePath(drafts, 'layout');
  redirect(`${drafts}/${encodeURIComponent(r.data.id)}`);
}
