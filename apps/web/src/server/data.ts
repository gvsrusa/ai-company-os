import { notFound } from 'next/navigation';
import { Me, Tenant, type Problem } from '@aicos/contracts';
import { api, requireSession, type ApiResult } from './api';

/** Unwraps a read: 404 (including resources outside the caller's tenants) → Next notFound(). */
export function must<T>(r: ApiResult<T>): T {
  if (r.ok) return r.data;
  // A malformed id in the URL (API 400 on a path/tenant parameter) is a missing page too;
  // any other 400 is a real contract bug and must surface as an error, not as "not found".
  const badId =
    r.status === 400 &&
    r.problem.code === 'validation_failed' &&
    (r.problem.errors ?? []).every((e) =>
      /^(tenantId|companyId|projectId|objectiveId|X-Tenant-Id)$/.test(e.path),
    ) &&
    (r.problem.errors ?? []).length > 0;
  if (r.status === 404 || badId) notFound();
  throw new ProblemError(r.problem);
}

export class ProblemError extends Error {
  constructor(readonly problem: Problem) {
    super(problem.detail);
  }
}

export async function loadMe() {
  return must(await api(Me, '/v1/me'));
}

export async function loadTenant(tenantId: string) {
  return must(await api(Tenant, `/v1/tenants/${encodeURIComponent(tenantId)}`));
}

export async function sessionName(): Promise<string> {
  return (await requireSession()).name;
}

/**
 * UI hint only: hides forms a role cannot use. The API enforces the real policy (ADR-0016,
 * SAD §17.1 forbids web importing authz), so a stale hint can never grant access.
 */
export const canManageCompanies = (role: string) => role === 'owner' || role === 'admin';
export const canCreateProjects = (role: string) => role !== 'auditor';
