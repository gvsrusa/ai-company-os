'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';
import type { z } from 'zod';
import {
  SkillAssignment,
  SkillInstallReceipt,
  SkillPreview,
  SkillRevocationReceipt,
  SkillTaskExclusions,
} from '@aicos/contracts';
import { api, type ApiResult } from '@/server/api';
import { confirmed, fromProblem, text, type FormState } from '@/server/forms';
import { diffSummary, parsePackage, toolList } from './model';

const NO_ANSWER =
  'No answer came back, so the change may already be saved. Reload the page to see what is true before trying again.';
const STALE =
  'This skill changed since you opened it. The page now shows what is installed; review it and try again.';

function refresh(tenantId: string, companyId: string) {
  revalidatePath(`/t/${tenantId}/c/${companyId}/agents/skills`);
  revalidatePath(`/t/${tenantId}/c/${companyId}/agents`);
}

/** One API write; transport failures become NO_ANSWER, problems become form state. */
async function send<T extends z.ZodType>(
  schema: T,
  path: string,
  opts: Parameters<typeof api>[2],
  values: Record<string, string>,
): Promise<{ ok: true; data: z.infer<T> } | { ok: false; state: FormState }> {
  let r: ApiResult<z.infer<T>>;
  try {
    r = await api(schema, path, { ...opts, canWriteCookies: true });
  } catch (e) {
    unstable_rethrow(e);
    return { ok: false, state: { error: NO_ANSWER, values } };
  }
  if (r.ok) return { ok: true, data: r.data };
  if (r.status === 412) return { ok: false, state: { error: STALE, values } };
  return { ok: false, state: fromProblem(r.problem, values) };
}
const co = (companyId: string) => `/v1/companies/${encodeURIComponent(companyId)}`;

/**
 * Install (owner/admin) the exact package the dialog showed: its digest and the installation
 * revision it was reviewed against are bound in, so changed bytes or a concurrent change install
 * nothing.
 */
export async function installAction(
  tenantId: string,
  companyId: string,
  reviewed: { source: 'builtin'; key: string; packageDigest: string; priorRevision: number },
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await send(
    SkillInstallReceipt,
    `${co(companyId)}/skill-installations`,
    {
      method: 'POST',
      body: reviewed,
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey') || randomUUID(),
    },
    {},
  );
  refresh(tenantId, companyId);
  if (!r.ok) return r.state;
  return {
    done: `Installed ${r.data.version.name} ${r.data.version.version} as revision ${r.data.installation?.revision ?? 1}.`,
  };
}

/**
 * Import a company or third-party package. The first submission verifies it and shows what it
 * is (digest, tools, files, who it affects) without writing; the second, explicit one installs
 * it (owner/admin) or records it as the author's private draft (member), bound to that digest.
 */
export async function importAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { source: text(fd, 'source'), package: text(fd, 'package') };
  const parsed = parsePackage(values.package);
  if (!parsed.ok) return { fieldErrors: { package: parsed.error }, values };
  const body = { source: values.source, package: parsed.value };
  const pv = await send(
    SkillPreview,
    `${co(companyId)}/skill-previews`,
    { method: 'POST', body, tenantId },
    values,
  );
  if (!pv.ok) return pv.state;
  const p = pv.data;
  if (!confirmed(fd))
    return {
      values,
      confirm: [
        `Verified ${p.name} ${p.version} from ${p.publisher.name}: package digest ${p.packageDigest}.`,
        `It needs ${toolList(p.requiredTools)}; installing grants no tool.`,
        p.diff ? `Update ${diffSummary(p.diff)}.` : 'Not installed in this company yet.',
        `${p.assignments.filter((a) => a.canUse).length} of ${p.assignments.length} employees have the tools it needs.`,
        p.canApprove
          ? 'Installing pins this exact digest for the company.'
          : 'You are not an owner or admin, so it is saved as your private draft for one to review.',
      ].join(' '),
    };
  const r = await send(
    SkillInstallReceipt,
    `${co(companyId)}/skill-installations`,
    {
      method: 'POST',
      body: { ...body, packageDigest: p.packageDigest, priorRevision: p.priorRevision },
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey') || randomUUID(),
    },
    values,
  );
  refresh(tenantId, companyId);
  if (!r.ok) return r.state;
  return {
    done: r.data.approved
      ? `Installed ${r.data.version.name} ${r.data.version.version}.`
      : `Saved ${r.data.version.name} ${r.data.version.version} as your draft. An owner or admin reviews it before anyone can use it.`,
  };
}

/** Approve a draft: pins exactly the digest the reviewer saw as the next installation revision. */
export async function approveAction(
  tenantId: string,
  companyId: string,
  key: string,
  reviewed: { versionId: string; packageDigest: string; priorRevision: number },
): Promise<FormState> {
  const r = await send(
    SkillInstallReceipt,
    `${co(companyId)}/skills/${encodeURIComponent(key)}/approvals`,
    { method: 'POST', body: reviewed, tenantId },
    {},
  );
  refresh(tenantId, companyId);
  if (!r.ok) return r.state;
  return { done: `Approved ${r.data.version.name} ${r.data.version.version}.` };
}

/** Revoke the installed version: runs given it are refused their next effect. */
export async function revokeAction(
  tenantId: string,
  companyId: string,
  key: string,
  reviewed: { versionId: string; priorRevision: number },
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const values = { reason: text(fd, 'reason') };
  const r = await send(
    SkillRevocationReceipt,
    `${co(companyId)}/skills/${encodeURIComponent(key)}/revocations`,
    { method: 'POST', body: { ...reviewed, reason: values.reason.trim() }, tenantId },
    values,
  );
  refresh(tenantId, companyId);
  if (!r.ok) return r.state;
  const n = r.data.fencedRuns;
  return {
    done: `Revoked ${r.data.version.name} ${r.data.version.version}. ${n === 0 ? 'No running run was using it.' : `${n} running run${n === 1 ? ' is' : 's are'} refused ${n === 1 ? 'its' : 'their'} next step.`}`,
  };
}

/** Assign or remove one skill for one employee, against the assignment revision shown. */
export async function assignAction(
  tenantId: string,
  companyId: string,
  agentId: string,
  key: string,
  revision: number,
  assigned: boolean,
): Promise<FormState> {
  const r = await send(
    SkillAssignment,
    `/v1/agents/${encodeURIComponent(agentId)}/skills/${encodeURIComponent(key)}`,
    { method: 'PUT', body: { assigned }, tenantId, ifMatch: revision },
    {},
  );
  refresh(tenantId, companyId);
  if (!r.ok) return r.state;
  return { done: `${assigned ? 'Assigned to' : 'Removed from'} ${r.data.agentName}.` };
}

/** Exclude a skill from (or return it to) every run of one task started from now on. */
export async function excludeAction(
  tenantId: string,
  taskId: string,
  key: string,
  exclude: boolean,
): Promise<FormState> {
  const r = await send(
    SkillTaskExclusions,
    `/v1/tasks/${encodeURIComponent(taskId)}/skill-exclusions/${encodeURIComponent(key)}`,
    { method: exclude ? 'PUT' : 'DELETE', ...(exclude ? { body: {} } : {}), tenantId },
    {},
  );
  revalidatePath(`/t/${tenantId}/task/${taskId}`);
  if (!r.ok) return r.state;
  return {
    done: exclude
      ? 'Excluded. New runs of this task are not given it; a running run is refused its next step.'
      : 'Included again for new runs of this task.',
  };
}
