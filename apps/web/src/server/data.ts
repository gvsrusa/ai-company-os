import { notFound } from 'next/navigation';
import { Me, MemberList, ReviewerCandidates, Tenant, type Problem } from '@aicos/contracts';
import { api, requireSession, type ApiResult } from './api';

/** Unwraps a read: 404 (including resources outside the caller's tenants) → Next notFound(). */
export function must<T>(r: ApiResult<T>): T {
  if (r.ok) return r.data;
  // A malformed id in the URL (API 400 on a path/tenant parameter) is a missing page too;
  // any other 400 is a real contract bug and must surface as an error, not as "not found".
  // Path ids are named `id` or `…Id` (requestId, runId, deploymentId…); reads send no body.
  const badId =
    r.status === 400 &&
    r.problem.code === 'validation_failed' &&
    (r.problem.errors ?? []).every((e) => /^(id|[a-z][A-Za-z]*Id|X-Tenant-Id)$/.test(e.path)) &&
    (r.problem.errors ?? []).length > 0;
  if (r.status === 404 || badId) notFound();
  throw new ProblemError(r.problem);
}

export class ProblemError extends Error {
  /**
   * Next.js keeps an error's own `digest` when it sends the error to the client boundary (the
   * message is stripped in production). The tenant error page reads it to tell "not allowed"
   * from a failure; it carries the stable problem code and nothing else.
   */
  readonly digest: string;
  constructor(readonly problem: Problem) {
    super(problem.detail);
    this.digest = `problem:${problem.code}`;
  }
}

export async function loadMe() {
  return must(await api(Me, '/v1/me'));
}

/** The caller and the tenant's member directory, for naming people and picking them. */
export async function loadPeople(tenantId: string) {
  const [me, members] = await Promise.all([
    loadMe(),
    api(MemberList, `/v1/tenants/${encodeURIComponent(tenantId)}/members`).then(must),
  ]);
  return { me, members: members.items };
}

/** Owners and admins may name themselves reviewer; members may not (separation of duties). */
export const canSelfReview = (role: string) => role === 'owner' || role === 'admin';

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

/** Who a review may be assigned to (ADR-0094): the API's own eligible set, by user id. */
export async function loadReviewerIds(tenantId: string): Promise<string[]> {
  const r = must(
    await api(
      ReviewerCandidates,
      `/v1/tenants/${encodeURIComponent(tenantId)}/reviewer-candidates`,
    ),
  );
  return r.items.map((x) => x.userId);
}
