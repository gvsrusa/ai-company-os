'use server';

import { randomUUID } from 'node:crypto';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import {
  Connection,
  DesignBrief,
  DesignConcept,
  DesignReview,
  PullRequest,
  ReconciliationResult,
  Repository,
} from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

const values = (fd: FormData) => {
  const v: Record<string, string> = {};
  for (const [k, val] of fd.entries())
    if (typeof val === 'string' && !k.startsWith('$') && k !== 'idempotencyKey') v[k] = val;
  return v;
};
const lines = (s: string) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

export async function createConnectionAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    displayName: text(fd, 'displayName'),
    credentialRef: text(fd, 'credentialRef').trim(),
    webhookSecretRef: text(fd, 'webhookSecretRef').trim() || null,
  };
  const r = await api(Connection, `/v1/companies/${encodeURIComponent(companyId)}/connections`, {
    method: 'POST',
    body,
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/c/${companyId}/integrations`);
  return {
    nextKey: randomUUID(),
    done: `Added ${r.data.displayName}. Verify it to check the credential.`,
  };
}

export async function verifyConnectionAction(
  tenantId: string,
  companyId: string,
  connectionId: string,
  _p: FormState,
): Promise<FormState> {
  const r = await api(Connection, `/v1/connections/${encodeURIComponent(connectionId)}/verify`, {
    method: 'POST',
    body: {},
    tenantId,
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(`/t/${tenantId}/c/${companyId}/integrations`);
  return r.data.status === 'active'
    ? { done: `Verified: signed in to GitHub as ${r.data.accountLogin}.` }
    : // The reason is on the card as "Last error"; say only what happened, not the same text twice.
      { error: 'Verification failed. The reason is shown under Last error.' };
}

export async function verifyRepositoryAction(
  tenantId: string,
  applicationId: string,
  repositoryId: string,
  provider: 'github' | 'local_git',
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  // ADR-0163: a local git repository is verified without a connection (the API refuses one);
  // a GitHub one names the connection chosen, which the API rechecks (status, company).
  const r = await api(Repository, `/v1/repositories/${encodeURIComponent(repositoryId)}/verify`, {
    method: 'POST',
    body: provider === 'local_git' ? {} : { connectionId: text(fd, 'connectionId') },
    tenantId,
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(`/t/${tenantId}/a/${applicationId}`);
  const local = r.data.provider === 'local_git';
  return r.data.verificationStatus === 'verified'
    ? {
        done: local
          ? `Verified the local repository (default branch ${r.data.defaultBranch}).`
          : `Verified on GitHub (default branch ${r.data.defaultBranch}, ${r.data.visibility}).`,
      }
    : {
        error: local
          ? 'The local repository could not be read. It is marked unreachable.'
          : 'GitHub could not find this repository with that connection. It is marked unreachable.',
      };
}

export async function createBriefAction(
  tenantId: string,
  projectId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    title: text(fd, 'title'),
    problem: text(fd, 'problem'),
    audience: text(fd, 'audience'),
    journeys: lines(text(fd, 'journeys')),
    acceptanceCriteria: lines(text(fd, 'acceptanceCriteria')),
    // Entered as a percentage of pixels; the API takes a share (0..1).
    deviationThreshold: Number.parseFloat(text(fd, 'deviationPercent') || '15') / 100,
  };
  const r = await api(DesignBrief, `/v1/projects/${encodeURIComponent(projectId)}/design-briefs`, {
    method: 'POST',
    body,
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values(fd));
  redirect(`/t/${tenantId}/design/${r.data.id}`);
}

export async function submitConceptAction(
  tenantId: string,
  briefId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    title: text(fd, 'title'),
    rationale: text(fd, 'rationale'),
    html: text(fd, 'html'),
  };
  const r = await api(DesignConcept, `/v1/design-briefs/${encodeURIComponent(briefId)}/concepts`, {
    method: 'POST',
    body,
    tenantId,
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/design/${briefId}`);
  const findings = r.data.renders.reduce((n, x) => n + x.a11yCritical + x.a11ySerious, 0);
  return {
    done: `Rendered "${r.data.title}" at desktop and narrow widths${findings ? `, with ${findings} blocking accessibility findings` : ' with no blocking accessibility findings'}.`,
  };
}

export async function renderConceptAction(
  tenantId: string,
  briefId: string,
  conceptId: string,
  _p: FormState,
): Promise<FormState> {
  const r = await api(
    DesignConcept,
    `/v1/design-concepts/${encodeURIComponent(conceptId)}/render`,
    { method: 'POST', body: {}, tenantId, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(`/t/${tenantId}/design/${briefId}`);
  return { done: 'Rendered.' };
}

export async function reviewAction(
  tenantId: string,
  briefId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    conceptId: text(fd, 'conceptId'),
    decision: text(fd, 'decision'),
    notes: text(fd, 'notes'),
  };
  const r = await api(DesignReview, `/v1/design-briefs/${encodeURIComponent(briefId)}/reviews`, {
    method: 'POST',
    body,
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/design/${briefId}`);
  redirect(`/t/${tenantId}/design/${briefId}`);
}

export async function refreshPullRequestAction(
  tenantId: string,
  taskId: string,
  pullRequestId: string,
  _p: FormState,
): Promise<FormState> {
  const r = await api(
    PullRequest,
    `/v1/pull-requests/${encodeURIComponent(pullRequestId)}/refresh`,
    { method: 'POST', body: {}, tenantId, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(`/t/${tenantId}/task/${taskId}`);
  const partial =
    r.data.checksCompleteness && r.data.checksCompleteness !== 'complete'
      ? ' (partial read: success cannot be established)'
      : '';
  return { done: `Read from GitHub: ${r.data.state}, checks ${r.data.checksStatus}${partial}.` };
}

export async function reconcileAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
): Promise<FormState> {
  const r = await api(
    ReconciliationResult,
    `/v1/companies/${encodeURIComponent(companyId)}/reconciliation`,
    { method: 'POST', tenantId, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(`/t/${tenantId}/c/${companyId}/integrations`);
  const { pullRequests: pr, repositories: rp } = r.data;
  const failed = pr.failed.length + rp.failed.length;
  const summary = `Checked ${pr.checked} pull request(s) and ${rp.checked} repositor${rp.checked === 1 ? 'y' : 'ies'}: ${pr.refreshed} refreshed, ${rp.verified} verified, ${rp.unreachable} unreachable.`;
  return failed
    ? {
        error: `${summary} ${failed} could not be checked: ${[...pr.failed, ...rp.failed].map((f) => f.error).join('; ')}`,
      }
    : { done: summary };
}
