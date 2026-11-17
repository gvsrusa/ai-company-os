'use server';

import { randomUUID } from 'node:crypto';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { Company, Project, Tenant, type Problem } from '@aicos/contracts';
import { api } from '@/server/api';

export interface FormState {
  error?: string;
  fieldErrors?: Record<string, string>;
  /** Server's current record after a version conflict, shown so the user decides consciously. */
  conflict?: { name: string; status: string; version: number };
  /** Fresh idempotency key for the next attempt after a rejected submission. */
  nextKey?: string;
  values?: Record<string, string>;
}

const text = (fd: FormData, k: string) => {
  const v = fd.get(k);
  return typeof v === 'string' ? v : '';
};

function fromProblem(p: Problem, values: Record<string, string>): FormState {
  const fieldErrors: Record<string, string> = {};
  for (const e of p.errors ?? []) if (!fieldErrors[e.path]) fieldErrors[e.path] = e.message;
  if (p.code === 'idempotency_key_reuse') {
    return {
      error:
        'This form was already submitted with different values. Submit again to send it as a new request.',
      nextKey: randomUUID(),
      values,
    };
  }
  return {
    error: Object.keys(fieldErrors).length ? 'Fix the highlighted fields and try again.' : p.detail,
    fieldErrors,
    nextKey: randomUUID(),
    values,
  };
}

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
  };
  const r = await api(Project, `/v1/companies/${encodeURIComponent(companyId)}/projects`, {
    method: 'POST',
    body: values,
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values);
  revalidatePath(`/t/${tenantId}/c/${companyId}`);
  redirect(`/t/${tenantId}/p/${r.data.id}`);
}
