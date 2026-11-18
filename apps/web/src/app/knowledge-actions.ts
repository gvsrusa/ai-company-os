'use server';

import { revalidatePath } from 'next/cache';
import { KnowledgeItem } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

const values = (fd: FormData) => {
  const v: Record<string, string> = {};
  for (const [k, val] of fd.entries())
    if (typeof val === 'string' && !k.startsWith('$') && k !== 'idempotencyKey') v[k] = val;
  return v;
};
const opt = (s: string) => (s.trim() === '' ? null : s.trim());

/** Records knowledge as the signed-in person (the API sets the author; KNW-001, KNW-008). */
export async function createKnowledgeAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  // Scope arrives as "company" or "<type>:<id>" from the picker.
  const [scopeType, scopeId] = (text(fd, 'scopeId') || 'company').split(':');
  const validUntil = opt(text(fd, 'validUntil'));
  if (validUntil && !/^\d{4}-\d{2}-\d{2}$/.test(validUntil))
    return {
      error: 'Fix the highlighted fields and try again.',
      fieldErrors: { validUntil: 'Use a date like 2027-03-31.' },
      values: values(fd),
    };
  const body = {
    kind: text(fd, 'kind'),
    title: text(fd, 'title'),
    body: text(fd, 'body'),
    scopeType,
    ...(scopeId ? { scopeId } : {}),
    sourceType: text(fd, 'sourceType') || 'human',
    sourceUri: opt(text(fd, 'sourceUri')),
    sourceRevision: opt(text(fd, 'sourceRevision')),
    validUntil: validUntil ? `${validUntil}T00:00:00Z` : null,
    classification: text(fd, 'classification') || 'internal',
  };
  const r = await api(KnowledgeItem, `/v1/companies/${encodeURIComponent(companyId)}/knowledge`, {
    method: 'POST',
    body,
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/c/${companyId}/knowledge`);
  const article = r.data.kind === 'inference' ? 'an' : 'a';
  return { done: `Recorded “${r.data.title}” as ${article} ${r.data.kind}.` };
}
