'use server';

import { randomUUID } from 'node:crypto';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import {
  DesignImplReview,
  DesignSystem,
  DesignSystemVersion,
  Member,
  ProjectDesignSystem,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

const values = (fd: FormData) => {
  const v: Record<string, string> = {};
  for (const [k, val] of fd.entries())
    if (typeof val === 'string' && !k.startsWith('$') && k !== 'idempotencyKey') v[k] = val;
  return v;
};

/** DES-002: owners and admins set a person's design roles. */
export async function setDesignRolesAction(
  tenantId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const userId = text(fd, 'userId');
  const roles = fd.getAll('roles').filter((r): r is string => typeof r === 'string');
  const r = await api(
    Member,
    `/v1/tenants/${encodeURIComponent(tenantId)}/members/${encodeURIComponent(userId)}/design-roles`,
    { method: 'PUT', body: { roles }, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}`);
  return {
    done: `${r.data.displayName} now holds: ${
      r.data.designRoles.length
        ? r.data.designRoles.map((x) => x.replace('_', ' ')).join(', ')
        : 'no design role'
    }.`,
  };
}

export async function createDesignSystemAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    DesignSystem,
    `/v1/companies/${encodeURIComponent(companyId)}/design-systems`,
    {
      method: 'POST',
      body: { name: text(fd, 'name') },
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  redirect(`/t/${tenantId}/ds/${r.data.id}`);
}

const parseJson = (
  raw: string,
  field: string,
): { ok: true; v: unknown } | { ok: false; e: FormState } => {
  try {
    return { ok: true, v: JSON.parse(raw) };
  } catch {
    return { ok: false, e: { fieldErrors: { [field]: 'This is not valid JSON.' } } };
  }
};

export async function publishDesignSystemVersionAction(
  tenantId: string,
  designSystemId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const tokens = parseJson(text(fd, 'tokens'), 'tokens');
  if (!tokens.ok) return { ...tokens.e, values: values(fd) };
  const componentsRaw = text(fd, 'components').trim();
  const components = componentsRaw
    ? parseJson(componentsRaw, 'components')
    : { ok: true as const, v: [] };
  if (!components.ok) return { ...components.e, values: values(fd) };
  const r = await api(
    DesignSystemVersion,
    `/v1/design-systems/${encodeURIComponent(designSystemId)}/versions`,
    {
      method: 'POST',
      body: { version: text(fd, 'version').trim(), tokens: tokens.v, components: components.v },
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/ds/${designSystemId}`);
  return { nextKey: randomUUID(), done: `Published version ${r.data.version}.` };
}

export async function adoptDesignSystemAction(
  tenantId: string,
  projectId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    ProjectDesignSystem,
    `/v1/projects/${encodeURIComponent(projectId)}/design-system`,
    {
      method: 'PUT',
      body: { designSystemVersionId: text(fd, 'designSystemVersionId') },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/p/${projectId}`);
  return {
    done: `The project now uses ${r.data.designSystemName} ${r.data.semver}. New design briefs render with its tokens.`,
  };
}

export async function createImplReviewAction(
  tenantId: string,
  briefId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    DesignImplReview,
    `/v1/design-briefs/${encodeURIComponent(briefId)}/implementation-reviews`,
    {
      method: 'POST',
      body: { pullRequestId: text(fd, 'pullRequestId'), html: text(fd, 'html') },
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/design/${briefId}`);
  const pct = (n: number | null) => (n === null ? 'unknown' : `${(n * 100).toFixed(1)}%`);
  return {
    nextKey: randomUUID(),
    done:
      r.data.status === 'passed'
        ? `Matches the approved design: ${pct(r.data.deviationScore)} of pixels differ, no new blocking accessibility findings.`
        : r.data.status === 'render_failed'
          ? `Not compared: ${r.data.failureReason}`
          : `Needs design re-review: ${pct(r.data.deviationScore)} of pixels differ (threshold ${pct(r.data.threshold)}), ${r.data.newBlockingA11y} new blocking accessibility findings.`,
  };
}

export async function decideImplReviewAction(
  tenantId: string,
  briefId: string,
  reviewId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    DesignImplReview,
    `/v1/design-implementation-reviews/${encodeURIComponent(reviewId)}/decision`,
    {
      method: 'POST',
      body: { decision: text(fd, 'decision'), notes: text(fd, 'notes') },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/design/${briefId}`);
  redirect(`/t/${tenantId}/design/${briefId}?tab=implementation`);
}
