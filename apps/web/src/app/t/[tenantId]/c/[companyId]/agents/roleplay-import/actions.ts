'use server';

import { randomUUID } from 'node:crypto';
import { redirect, unstable_rethrow } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import {
  Agent,
  ROLEPLAY_CARD_HEADERS,
  RoleplayCardPreview,
  RoleplayCardPreviewCreate,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { plainMessage } from '@/components/messages';

/**
 * Cowork 05c (ADR-0240): preview a character card, then import exactly the previewed name and
 * rules through the ordinary agent-create writer, bound to the preview and its content digest.
 */
export type PreviewResult =
  { ok: true; preview: RoleplayCardPreview } | { ok: false; error: string; problems: string[] };

export async function previewCardAction(
  tenantId: string,
  companyId: string,
  input: { encoding: 'png' | 'json'; contentBase64: string },
): Promise<PreviewResult> {
  const body = RoleplayCardPreviewCreate.safeParse(input);
  if (!body.success)
    return {
      ok: false,
      error: 'Choose a PNG or JSON character card of at most 512 KiB.',
      problems: [],
    };
  try {
    const r = await api(
      RoleplayCardPreview,
      `/v1/companies/${encodeURIComponent(companyId)}/roleplay-card-previews`,
      {
        method: 'POST',
        body: body.data,
        tenantId,
        idempotencyKey: randomUUID(),
        canWriteCookies: true,
      },
    );
    if (r.ok) return { ok: true, preview: r.data };
    return {
      ok: false,
      error:
        r.status === 413
          ? 'That file is larger than 512 KiB. Nothing was read.'
          : (r.problem.detail ?? 'The card could not be read.'),
      problems: (r.problem.errors ?? []).map((e) => `${e.path}: ${plainMessage(e.message)}`),
    };
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, error: 'No answer came back. Try the preview again.', problems: [] };
  }
}

export type ImportResult = { error?: string; fieldErrors?: Record<string, string> };

export async function importCardAction(
  tenantId: string,
  companyId: string,
  preview: { id: string; name: string; instructions: string; contentDigest: string },
  fields: { slug: string; roleTitle: string; modelRoute: string; idempotencyKey: string },
): Promise<ImportResult> {
  let r;
  try {
    r = await api(Agent, `/v1/companies/${encodeURIComponent(companyId)}/agents`, {
      method: 'POST',
      body: {
        slug: fields.slug.trim(),
        name: preview.name,
        roleTitle: fields.roleTitle.trim(),
        instructions: preview.instructions,
        modelRoute: fields.modelRoute,
      },
      tenantId,
      idempotencyKey: fields.idempotencyKey,
      headers: {
        [ROLEPLAY_CARD_HEADERS.id]: preview.id,
        [ROLEPLAY_CARD_HEADERS.digest]: preview.contentDigest,
      },
      canWriteCookies: true,
    });
  } catch (e) {
    unstable_rethrow(e);
    return {
      error:
        'No answer came back, so the assistant may already exist. Import again: the same request is sent and at most one assistant is created.',
    };
  }
  if (!r.ok) {
    const fieldErrors: Record<string, string> = {};
    for (const e of r.problem.errors ?? []) {
      const f = e.path.split('.')[0] ?? '';
      if (['slug', 'roleTitle', 'modelRoute'].includes(f)) fieldErrors[f] = plainMessage(e.message);
    }
    return { error: r.problem.detail ?? 'The assistant was not created.', fieldErrors };
  }
  revalidatePath(`/t/${tenantId}/c/${companyId}/agents`);
  redirect(
    `/t/${tenantId}/c/${companyId}/agents/installed?agent=${encodeURIComponent(r.data.id)}#assistant`,
  );
}
