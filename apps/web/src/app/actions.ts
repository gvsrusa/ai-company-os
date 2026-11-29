'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { Company, Project, Tenant } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

export type { FormState };

export async function createTenantAction(_prev: FormState, fd: FormData): Promise<FormState> {
  const values = { slug: text(fd, 'slug').trim(), name: text(fd, 'name') };
  const r = await api(Tenant, '/v1/tenants', {
    method: 'POST',
    body: values,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values);
  revalidatePath('/');
  redirect(`/t/${r.data.id}`);
}

export async function createCompanyAction(
  tenantId: string,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    slug: text(fd, 'slug').trim(),
    name: text(fd, 'name'),
    status: text(fd, 'status') || 'active',
  };
  const r = await api(Company, `/v1/tenants/${encodeURIComponent(tenantId)}/companies`, {
    method: 'POST',
    body: values,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values);
  revalidatePath(`/t/${tenantId}`, 'layout');
  redirect(`/t/${tenantId}/c/${r.data.id}`);
}

export async function updateCompanyAction(
  tenantId: string,
  companyId: string,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { name: text(fd, 'name'), status: text(fd, 'status') };
  const version = Number(text(fd, 'version'));
  const r = await api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, {
    method: 'PATCH',
    body: values,
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  if (r.ok) {
    revalidatePath(`/t/${tenantId}`, 'layout');
    return {
      values: { name: r.data.name, status: r.data.status, version: String(r.data.version) },
    };
  }
  if (r.status === 412) {
    const current = await api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, {
      tenantId,
      canWriteCookies: true,
    });
    if (current.ok) {
      revalidatePath(`/t/${tenantId}`, 'layout');
      return {
        error:
          'Someone else changed this company after you opened it. Review their version below, then save again to replace it.',
        conflict: {
          name: current.data.name,
          status: current.data.status,
          version: current.data.version,
        },
        values: { ...values, version: String(current.data.version) },
      };
    }
  }
  return fromProblem(r.problem, { ...values, version: String(version) });
}

export async function createProjectAction(
  tenantId: string,
  companyId: string,
  _prev: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = {
    slug: text(fd, 'slug').trim(),
    name: text(fd, 'name'),
    description: text(fd, 'description'),
    objectiveId: text(fd, 'objectiveId'),
  };
  // ADR-0171: an onboarding form creates the company's first project only, then continues into
  // the new project's checklist.
  const first = text(fd, 'onlyIfFirst') === 'yes';
  const r = await api(Project, `/v1/companies/${encodeURIComponent(companyId)}/projects`, {
    method: 'POST',
    body: {
      ...values,
      objectiveId: values.objectiveId || null,
      ...(first ? { onlyIfFirst: true } : {}),
    },
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) {
    // A teammate created the company's first project meanwhile: nothing was created. Home
    // recomputes the onboarding choice and offers their project instead of a second one.
    if (first && r.problem.code === 'first_project_exists') {
      revalidatePath(`/t/${tenantId}`, 'layout');
      redirect(`/t/${tenantId}?firstProject=${encodeURIComponent(companyId)}#first-deliverable-h`);
    }
    return fromProblem(r.problem, values);
  }
  revalidatePath(`/t/${tenantId}`, 'layout');
  redirect(
    first ? `/t/${tenantId}/p/${r.data.id}?tab=tasks#setup-h` : `/t/${tenantId}/p/${r.data.id}`,
  );
}
