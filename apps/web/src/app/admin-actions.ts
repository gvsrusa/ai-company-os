'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import {
  Agent,
  ApprovalPolicy,
  ApprovalPolicyList,
  Blueprint,
  BlueprintPlan,
  BlueprintVersionSummary,
  EventRedelivery,
  ExecutionPolicy,
  KnowledgeItem,
  ModelEndpoint,
  Signal,
  SignalDetail,
  SignalSource,
  SignalSourceList,
  TenantSecret,
  TenantSecretList,
  TrackerConflict,
  TrackerLink,
  TrackerSyncResult,
  WorkerInstallation,
  WorkerPool,
  WorkerPoolIssued,
} from '@aicos/contracts';
import type { z } from 'zod';
import { api, type ApiResult } from '@/server/api';
import { STALE, confirmed, fromProblem, text, type FormState } from '@/server/forms';
import { usd } from '@/components/chrome';
import { consentProblem, retentionAcknowledgement, withConsent } from '@/app/store-consent';
import { parsePreviewed, planChanges } from '@/components/blueprint-plan-diff';

/**
 * Server actions for the administration pages (worker pools, secrets, blueprints, policies,
 * agents, endpoints, knowledge upkeep, signal sources). Every call goes through the API with the
 * signed-in person's token: the web tier holds no authority of its own.
 */
const enc = encodeURIComponent;
const values = (fd: FormData, omit: string[] = []) => {
  const v: Record<string, string> = {};
  for (const [k, val] of fd.entries())
    if (
      typeof val === 'string' &&
      !k.startsWith('$') &&
      k !== 'idempotencyKey' &&
      k !== 'confirmed' &&
      !omit.includes(k)
    )
      v[k] = val;
  return v;
};
const int = (fd: FormData, k: string) => Number.parseInt(text(fd, k), 10);
const strings = (fd: FormData, k: string) =>
  fd.getAll(k).filter((v): v is string => typeof v === 'string');
const routes = (s: string) => s.split(/[\s,]+/).filter(Boolean);
const companyPath = (tenantId: string, companyId: string, section: string) =>
  `/t/${tenantId}/c/${companyId}/${section}`;

/** A rejected write: 412 shows the record as it is now; anything else maps the problem. */
async function rejected<T>(
  r: Extract<ApiResult<T>, { ok: false }>,
  v: Record<string, string>,
  current: () => Promise<FormState['current'] | undefined>,
): Promise<FormState> {
  if (r.status === 412) {
    const now = await current();
    return { error: STALE, values: v, ...(now ? { current: now } : {}) };
  }
  return fromProblem(r.problem, v);
}

/** Whole dollars and cents to integer micro-dollars; null when not a non-negative amount. */
function dollarsToMicros(s: string): number | null {
  const t = s.trim().replace(/^\$/, '');
  if (!/^\d{1,7}(\.\d{1,6})?$/.test(t)) return null;
  const [whole = '0', frac = ''] = t.split('.');
  return Number(whole) * 1_000_000 + Number(frac.padEnd(6, '0'));
}

// ------------------------------------------------------------------ worker pools (RUN-012)
export async function createPoolAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(WorkerPoolIssued, `/v1/companies/${enc(companyId)}/worker-pools`, {
    method: 'POST',
    body: { name: text(fd, 'name') },
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(companyPath(tenantId, companyId, 'worker-pools'));
  return {
    nextKey: randomUUID(),
    done: `Created worker pool ${r.data.name}.`,
    ...(r.data.token
      ? {
          once: {
            label: `Pool token for ${r.data.name}`,
            value: r.data.token,
            help: 'Copy it now into the private worker’s PRIVATE_POOL_TOKEN setting. It is shown only this once and stored only as a digest; if it is lost, revoke the pool and create a new one.',
          },
        }
      : {
          error:
            'This request was already answered; the token was shown then and cannot be shown again. Revoke the pool if the token was lost.',
        }),
  };
}

export async function revokePoolAction(
  tenantId: string,
  companyId: string,
  poolId: string,
  name: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  if (!confirmed(fd))
    return {
      confirm: `Revoke ${name}? Its token stops working at once and agents assigned to it can no longer run until moved to another pool. This cannot be undone.`,
    };
  const r = await api(WorkerPool, `/v1/worker-pools/${enc(poolId)}/revoke`, {
    method: 'POST',
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(companyPath(tenantId, companyId, 'worker-pools'));
  if (!r.ok) return fromProblem(r.problem, {});
  return { done: `Revoked ${r.data.name}.` };
}

/** ADR-0195: revokes one installation of a pool; its siblings keep working. */
export async function revokeInstallationAction(
  tenantId: string,
  companyId: string,
  poolId: string,
  installationId: string,
  label: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  if (!confirmed(fd))
    return {
      confirm: `Revoke installation ${label}? Its credentials stop working at once; jobs it holds are not renewed and go to another worker of the pool when their lease runs out. Its key can never enroll again. This cannot be undone.`,
    };
  const r = await api(
    WorkerInstallation,
    `/v1/worker-pools/${enc(poolId)}/installations/${enc(installationId)}/revoke`,
    { method: 'POST', tenantId, ifMatch: version, canWriteCookies: true },
  );
  revalidatePath(companyPath(tenantId, companyId, 'worker-pools'));
  if (!r.ok) return fromProblem(r.problem, {});
  const held = r.data.heldLeases.length;
  return {
    done:
      held === 0
        ? `Revoked installation ${label}.`
        : `Revoked installation ${label}. ${held === 1 ? 'Its job goes' : `Its ${held} jobs go`} to another worker when the lease runs out.`,
  };
}

/** ADR-0195: whether the shared pool token still runs jobs, and whether new machines enroll. */
export async function setPoolAccessAction(
  tenantId: string,
  companyId: string,
  poolId: string,
  accessVersion: number,
  access: { sharedTokenJobs: boolean; enrollmentOpen: boolean },
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  if (!access.sharedTokenJobs && !confirmed(fd))
    return {
      confirm:
        'Turn off the shared pool token for jobs? Workers still on the shared token stop at their next call; enrolled installations keep working. Jobs leased with the shared token run out and are offered again.',
    };
  const r = await api(WorkerPool, `/v1/worker-pools/${enc(poolId)}/access`, {
    method: 'PUT',
    body: access,
    tenantId,
    ifMatch: accessVersion,
    canWriteCookies: true,
  });
  revalidatePath(companyPath(tenantId, companyId, 'worker-pools'));
  if (!r.ok) return fromProblem(r.problem, {});
  return { done: 'Saved the pool’s access.' };
}

// ------------------------------------------------------------------ secrets (INT-001)
async function currentSecret(tenantId: string, companyId: string, name: string) {
  const r = await api(TenantSecretList, `/v1/companies/${enc(companyId)}/secrets`, {
    tenantId,
    canWriteCookies: true,
  });
  const s = r.ok ? r.data.items.find((x) => x.name === name) : undefined;
  if (!s) return undefined;
  return {
    title: `Secret ${s.name}`,
    version: s.version,
    fields: [
      { label: 'Status', value: s.status },
      { label: 'Updated', value: s.updatedAt },
    ],
  };
}

/** Sets a new secret (version null) or replaces one; the value is never echoed back. */
export async function putSecretAction(
  tenantId: string,
  companyId: string,
  fixedName: string | null,
  version: number | null,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const name = (fixedName ?? text(fd, 'name')).trim();
  const v = values(fd, ['value']);
  if (!/^[A-Z][A-Z0-9_]{2,63}$/.test(name))
    return {
      error: 'Fix the highlighted fields and try again.',
      fieldErrors: { name: '3 to 64 characters: A-Z, 0-9 and _, starting with a letter.' },
      values: v,
    };
  const r = await api(TenantSecret, `/v1/companies/${enc(companyId)}/secrets/${enc(name)}`, {
    method: 'PUT',
    body: { value: text(fd, 'value') },
    tenantId,
    ...(version === null ? {} : { ifMatch: version }),
    canWriteCookies: true,
  });
  revalidatePath(companyPath(tenantId, companyId, 'secrets'));
  if (!r.ok) {
    if (r.status === 428)
      return {
        error: `A secret named ${name} already exists. Use “Replace value” on it below instead.`,
        values: v,
      };
    return rejected(r, v, () => currentSecret(tenantId, companyId, name));
  }
  return {
    done:
      r.status === 201
        ? `Stored ${r.data.name}. Reference it as ${r.data.reference}.`
        : `Replaced the value of ${r.data.name} (version ${r.data.version}).`,
  };
}

export async function revokeSecretAction(
  tenantId: string,
  companyId: string,
  name: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  if (!confirmed(fd))
    return {
      confirm: `Revoke ${name}? Connections, endpoints and subscriptions that reference vault:${name} stop working until it is set again.`,
    };
  const r = await api(TenantSecret, `/v1/companies/${enc(companyId)}/secrets/${enc(name)}`, {
    method: 'DELETE',
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(companyPath(tenantId, companyId, 'secrets'));
  if (!r.ok) return rejected(r, {}, () => currentSecret(tenantId, companyId, name));
  return { done: `Revoked ${r.data.name}.` };
}

// ------------------------------------------------------------------ blueprints (ORG-006)
export async function createBlueprintAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(Blueprint, `/v1/companies/${enc(companyId)}/blueprints`, {
    method: 'POST',
    body: { name: text(fd, 'name'), description: text(fd, 'description') },
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(companyPath(tenantId, companyId, 'blueprints'));
  return {
    nextKey: randomUUID(),
    done: `Created blueprint ${r.data.name}. Capture a version to record this company’s setup.`,
  };
}

export async function captureBlueprintAction(
  tenantId: string,
  companyId: string,
  blueprintId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    BlueprintVersionSummary,
    `/v1/companies/${enc(companyId)}/blueprints/${enc(blueprintId)}/versions`,
    {
      method: 'POST',
      body: {},
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(companyPath(tenantId, companyId, 'blueprints'));
  const c = r.data.counts;
  return {
    nextKey: randomUUID(),
    done: `Captured version ${r.data.number}: ${c.departments} departments, ${c.agents} AI employees, ${c.projects} projects, ${c.approvalPolicies} approval policies.`,
  };
}

/**
 * ADR-0154: applies exactly the plan the founder previewed: its `planDigest` and policy choice
 * travel with the form. If the plan changed since (a relevant target changed), nothing is
 * written; the refreshed plan is compared with the previewed one and the page re-renders with
 * it, so applying again confirms that version.
 */
export async function applyBlueprintAction(
  tenantId: string,
  companyId: string,
  versionId: string,
  blueprintName: string,
  versionNumber: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const allowWeakerPolicies = fd.get('allowWeakerPolicies') === 'true';
  const r = await api(BlueprintPlan, `/v1/companies/${enc(companyId)}/apply-blueprint`, {
    method: 'POST',
    body: { versionId, dryRun: false, allowWeakerPolicies, planDigest: text(fd, 'planDigest') },
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok && r.problem.code === 'blueprint_plan_changed') {
    const fresh = await api(BlueprintPlan, `/v1/companies/${enc(companyId)}/apply-blueprint`, {
      method: 'POST',
      body: { versionId, dryRun: true, allowWeakerPolicies },
      tenantId,
      canWriteCookies: true,
    });
    revalidatePath(companyPath(tenantId, companyId, 'blueprints'));
    return {
      error:
        'Nothing was applied: the plan changed since you previewed it. The changes are listed below and the plan above is now the refreshed one; review it, then apply again to confirm that version.',
      ...(fresh.ok
        ? {
            current: {
              title: `The plan for ${blueprintName}`,
              version: versionNumber,
              fields: planChanges(parsePreviewed(text(fd, 'previewed')), fresh.data.items),
            },
          }
        : {}),
      nextKey: randomUUID(),
    };
  }
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(companyPath(tenantId, companyId, 'blueprints'));
  const p = r.data;
  return {
    nextKey: randomUUID(),
    done: `Applied: ${p.created} created, ${p.present} already present, ${p.kept} policies kept, ${p.weakens} weaker policies ${p.allowWeakerPolicies ? 'applied' : 'left out'}, ${p.conflicts} conflicts.`,
  };
}

// ------------------------------------------------------------------ policies (RUN-003, ORG-005)
async function currentExecutionPolicy(tenantId: string, companyId: string) {
  const r = await api(ExecutionPolicy, `/v1/companies/${enc(companyId)}/execution-policy`, {
    tenantId,
    canWriteCookies: true,
  });
  if (!r.ok) return undefined;
  const p = r.data;
  return {
    title: 'Execution policy',
    version: p.version,
    fields: [
      { label: 'Allowed models', value: p.allowedModelRoutes.join(', ') },
      { label: 'Routing', value: p.routing },
      { label: 'Cost per run', value: usd(p.maxCostMicros) },
      {
        label: 'Limits',
        value: `${p.maxSteps} steps, ${p.maxToolCalls} tool calls, ${p.maxTotalTokens} tokens, ${p.maxDurationSeconds} s`,
      },
    ],
  };
}

export async function saveExecutionPolicyAction(
  tenantId: string,
  companyId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const v = values(fd);
  const cost = dollarsToMicros(text(fd, 'maxCostUsd'));
  if (cost === null)
    return {
      error: 'Fix the highlighted fields and try again.',
      fieldErrors: { maxCostUsd: 'Enter an amount in dollars such as 0.50 (up to 6 decimals).' },
      values: v,
    };
  const body = {
    allowedTools: strings(fd, 'allowedTools'),
    allowedModelRoutes: routes(text(fd, 'allowedModelRoutes')),
    maxSteps: int(fd, 'maxSteps'),
    maxToolCalls: int(fd, 'maxToolCalls'),
    maxTotalTokens: int(fd, 'maxTotalTokens'),
    maxDurationSeconds: int(fd, 'maxDurationSeconds'),
    maxCostMicros: cost,
    routing: text(fd, 'routing'),
    sandboxNetwork: 'none',
  };
  const r = await api(ExecutionPolicy, `/v1/companies/${enc(companyId)}/execution-policy`, {
    method: 'PUT',
    body,
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(companyPath(tenantId, companyId, 'agents'));
  if (!r.ok) return rejected(r, v, () => currentExecutionPolicy(tenantId, companyId));
  return {
    done: `Policy saved (version ${r.data.version}). New runs use it; running ones keep their limits.`,
  };
}

const describePolicy = (p: z.infer<typeof ApprovalPolicy>) => [
  { label: 'Approvals needed', value: String(p.requiredApprovals) },
  { label: 'Approver role', value: p.approverRole },
  { label: 'Expires after', value: `${p.expiresAfterHours} hours` },
  ...(p.gatedEnvironments
    ? [{ label: 'Gated environments', value: p.gatedEnvironments.join(', ') }]
    : []),
  { label: 'Sole approver', value: p.allowSoleApprover ? 'Allowed' : 'Not allowed' },
];

export async function saveApprovalPolicyAction(
  tenantId: string,
  companyId: string,
  action: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const v = values(fd);
  const gated = strings(fd, 'gatedEnvironments');
  const r = await api(
    ApprovalPolicy,
    `/v1/companies/${enc(companyId)}/approval-policies/${enc(action)}`,
    {
      method: 'PUT',
      body: {
        requiredApprovals: int(fd, 'requiredApprovals'),
        approverRole: text(fd, 'approverRole'),
        expiresAfterHours: int(fd, 'expiresAfterHours'),
        ...(action === 'deployment.promote'
          ? { gatedEnvironments: [...new Set(['production', ...gated])] }
          : {}),
        allowSoleApprover: fd.get('allowSoleApprover') === 'true',
      },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  revalidatePath(companyPath(tenantId, companyId, 'agents'));
  if (!r.ok)
    return rejected(r, v, async () => {
      const l = await api(ApprovalPolicyList, `/v1/companies/${enc(companyId)}/approval-policies`, {
        tenantId,
        canWriteCookies: true,
      });
      const p = l.ok ? l.data.items.find((x) => x.action === action) : undefined;
      return p
        ? { title: `Policy for ${action}`, version: p.version, fields: describePolicy(p) }
        : undefined;
    });
  return { done: `Saved the ${action} policy (version ${r.data.version}).` };
}

// ------------------------------------------------------------------ agents and endpoints
export async function updateAgentAction(
  tenantId: string,
  companyId: string,
  agentId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const v = values(fd);
  // Retiring is permanent (the API refuses every later change): confirm it explicitly.
  if (text(fd, 'status') === 'retired' && !confirmed(fd))
    return {
      confirm: 'Retire this AI employee? It can never run or be changed again.',
      values: v,
    };
  const opt = (k: string) => text(fd, k) || null;
  const body = {
    status: text(fd, 'status'),
    modelRoutes: routes(text(fd, 'modelRoutes')),
    departmentId: opt('departmentId'),
    reportsToAgentId: opt('reportsToAgentId'),
    designRole: text(fd, 'designRole'),
    // Sent only when the form offers it (pools enabled); the API re-checks only a changed pool.
    ...(fd.has('workerPoolId') ? { workerPoolId: opt('workerPoolId') } : {}),
  };
  const r = await api(Agent, `/v1/agents/${enc(agentId)}`, {
    method: 'PATCH',
    body,
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(companyPath(tenantId, companyId, 'agents'));
  if (!r.ok)
    return rejected(r, v, async () => {
      const a = await api(Agent, `/v1/agents/${enc(agentId)}`, { tenantId, canWriteCookies: true });
      if (!a.ok) return undefined;
      return {
        title: a.data.name,
        version: a.data.version,
        fields: [
          { label: 'Status', value: a.data.status },
          { label: 'Models', value: a.data.modelRoutes.join(' ') },
          { label: 'Design role', value: a.data.designRole },
        ],
      };
    });
  return { done: `Saved ${r.data.name} (version ${r.data.version}).` };
}

export async function updateEndpointAction(
  tenantId: string,
  companyId: string,
  endpointId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const v = withConsent(values(fd));
  const baseUrl = text(fd, 'baseUrl').trim();
  const r = await api(ModelEndpoint, `/v1/model-endpoints/${enc(endpointId)}`, {
    method: 'PATCH',
    body: {
      baseUrl,
      credentialRef: text(fd, 'credentialRef').trim() || null,
      pricePer1kPromptMicros: int(fd, 'pricePer1kPromptMicros'),
      pricePer1kCompletionMicros: int(fd, 'pricePer1kCompletionMicros'),
      storeCompletions: fd.get('storeCompletions') === 'true',
      retentionAcknowledgement: retentionAcknowledgement(fd, companyId, baseUrl, version),
    },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(companyPath(tenantId, companyId, 'agents'));
  if (!r.ok)
    return rejected({ ...r, problem: consentProblem(r.problem) }, v, async () => {
      const e = await api(ModelEndpoint, `/v1/model-endpoints/${enc(endpointId)}`, {
        tenantId,
        canWriteCookies: true,
      });
      if (!e.ok) return undefined;
      return {
        title: `Endpoint ${e.data.alias}`,
        version: e.data.version,
        fields: [
          { label: 'Base URL', value: e.data.baseUrl },
          { label: 'Credential', value: e.data.credentialRef ?? 'None' },
          {
            label: 'Price per 1k tokens',
            value: `${usd(e.data.pricePer1kPromptMicros)} / ${usd(e.data.pricePer1kCompletionMicros)}`,
          },
          {
            label: 'Completion receipts',
            value: e.data.storeCompletions ? 'Stored by the provider' : 'Not requested',
          },
        ],
      };
    });
  return { done: `Saved endpoint ${r.data.alias} (version ${r.data.version}).` };
}

// ------------------------------------------------------------------ knowledge (KNW-002, KNW-005)
async function currentKnowledge(tenantId: string, knowledgeId: string) {
  const k = await api(KnowledgeItem, `/v1/knowledge/${enc(knowledgeId)}`, {
    tenantId,
    canWriteCookies: true,
  });
  if (!k.ok) return undefined;
  return {
    title: k.data.title,
    version: k.data.version,
    fields: [
      { label: 'Status', value: k.data.freshness.status },
      { label: 'Content', value: k.data.body.slice(0, 300) },
    ],
  };
}

export async function editKnowledgeAction(
  tenantId: string,
  companyId: string,
  knowledgeId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const v = values(fd);
  const validUntil = text(fd, 'validUntil').trim();
  if (validUntil && !/^\d{4}-\d{2}-\d{2}$/.test(validUntil))
    return {
      error: 'Fix the highlighted fields and try again.',
      fieldErrors: { validUntil: 'Use a date like 2027-03-31.' },
      values: v,
    };
  const r = await api(KnowledgeItem, `/v1/knowledge/${enc(knowledgeId)}`, {
    method: 'PATCH',
    body: {
      title: text(fd, 'title'),
      body: text(fd, 'body'),
      sourceUri: text(fd, 'sourceUri').trim() || null,
      sourceRevision: text(fd, 'sourceRevision').trim() || null,
      validUntil: validUntil ? `${validUntil}T00:00:00Z` : null,
    },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(companyPath(tenantId, companyId, 'knowledge'));
  if (!r.ok) return rejected(r, v, () => currentKnowledge(tenantId, knowledgeId));
  return {
    done:
      r.data.id === knowledgeId
        ? `Saved “${r.data.title}” (version ${r.data.version}).`
        : `Recorded a new version of “${r.data.title}”; the previous one is now superseded.`,
  };
}

export async function invalidateKnowledgeAction(
  tenantId: string,
  companyId: string,
  knowledgeId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const v = values(fd);
  const r = await api(KnowledgeItem, `/v1/knowledge/${enc(knowledgeId)}/invalidate`, {
    method: 'POST',
    body: { reason: text(fd, 'reason') },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(companyPath(tenantId, companyId, 'knowledge'));
  if (!r.ok) return rejected(r, v, () => currentKnowledge(tenantId, knowledgeId));
  return { done: `Invalidated “${r.data.title}”. It no longer appears as current knowledge.` };
}

// ------------------------------------------------------------------ signals (OPS-004)
export async function disableSignalSourceAction(
  tenantId: string,
  companyId: string,
  sourceId: string,
  name: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  if (!confirmed(fd))
    return {
      confirm: `Disable ${name}? Signed deliveries to it are refused from now on.`,
    };
  const r = await api(SignalSource, `/v1/signal-sources/${enc(sourceId)}/disable`, {
    method: 'POST',
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(companyPath(tenantId, companyId, 'incidents'));
  if (!r.ok)
    return rejected(r, {}, async () => {
      const l = await api(SignalSourceList, `/v1/companies/${enc(companyId)}/signal-sources`, {
        tenantId,
        canWriteCookies: true,
      });
      const s = l.ok ? l.data.items.find((x) => x.id === sourceId) : undefined;
      return s
        ? { title: s.name, version: s.version, fields: [{ label: 'Status', value: s.status }] }
        : undefined;
    });
  return { done: `Disabled ${r.data.name}.` };
}

/** Assigns a signal from the triage queue to an application (the API decides on a task). */
export async function assignSignalAction(
  tenantId: string,
  companyId: string,
  signalId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const v = values(fd);
  const r = await api(Signal, `/v1/signals/${enc(signalId)}`, {
    method: 'PATCH',
    body: { applicationId: text(fd, 'applicationId') },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(companyPath(tenantId, companyId, 'incidents'));
  if (!r.ok)
    return rejected(r, v, async () => {
      const s = await api(SignalDetail, `/v1/signals/${enc(signalId)}`, {
        tenantId,
        canWriteCookies: true,
      });
      if (!s.ok) return undefined;
      return {
        title: s.data.signal.title,
        version: s.data.signal.version,
        fields: [
          { label: 'Status', value: s.data.signal.status },
          { label: 'Application', value: s.data.signal.applicationId ?? 'Unassigned' },
        ],
      };
    });
  return {
    done: r.data.taskId ? 'Assigned; a remediation task was created.' : 'Assigned.',
  };
}

// ------------------------------------------------------------------ event subscriptions (INT-012)
/** Starts a new delivery round for a dead-lettered event (owner/admin; ADR-0048). */
export async function redeliverEventAction(
  tenantId: string,
  companyId: string,
  subscriptionId: string,
  eventId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    EventRedelivery,
    `/v1/event-subscriptions/${enc(subscriptionId)}/redeliveries`,
    {
      method: 'POST',
      body: { eventId },
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    },
  );
  revalidatePath(companyPath(tenantId, companyId, 'integrations'));
  if (!r.ok) return fromProblem(r.problem, {});
  return {
    nextKey: randomUUID(),
    done: `Queued round ${r.data.round}: the relay delivers the event again with up to 8 attempts.`,
  };
}

// ------------------------------------------------------------------ tracker sync (WORK-003)
const taskPath = (tenantId: string, taskId: string) => `/t/${tenantId}/task/${taskId}`;

async function currentLink(tenantId: string, taskId: string) {
  const l = await api(TrackerLink, `/v1/tasks/${enc(taskId)}/tracker-link`, {
    tenantId,
    canWriteCookies: true,
  });
  if (!l.ok) return undefined;
  return {
    title: `Issue #${l.data.issueNumber}`,
    version: l.data.version,
    fields: [
      { label: 'Conflict policy', value: l.data.conflictPolicy },
      { label: 'Last sync', value: l.data.lastSyncStatus ?? 'never' },
    ],
  };
}

export async function linkTrackerAction(
  tenantId: string,
  taskId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const v = values(fd);
  const createIssue = text(fd, 'mode') !== 'existing';
  const issue = text(fd, 'issueNumber').trim();
  if (!createIssue && !/^[1-9]\d{0,9}$/.test(issue))
    return {
      error: 'Fix the highlighted fields and try again.',
      fieldErrors: { issueNumber: 'Enter the number of an existing issue, such as 42.' },
      values: v,
    };
  const r = await api(TrackerLink, `/v1/tasks/${enc(taskId)}/tracker-link`, {
    method: 'POST',
    body: {
      repositoryId: text(fd, 'repositoryId'),
      createIssue,
      ...(createIssue ? {} : { issueNumber: Number(issue) }),
      conflictPolicy: text(fd, 'conflictPolicy') || 'manual',
    },
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, v);
  revalidatePath(taskPath(tenantId, taskId));
  return { nextKey: randomUUID(), done: `Linked to issue #${r.data.issueNumber}.` };
}

export async function syncTrackerAction(
  tenantId: string,
  taskId: string,
  linkId: string,
  _p: FormState,
): Promise<FormState> {
  const r = await api(TrackerSyncResult, `/v1/tracker-links/${enc(linkId)}/sync`, {
    method: 'POST',
    tenantId,
    canWriteCookies: true,
  });
  revalidatePath(taskPath(tenantId, taskId));
  if (!r.ok) return fromProblem(r.problem, {});
  const s = r.data;
  if (s.outcome === 'failed') return { error: `Sync failed: ${s.error ?? 'unknown error'}` };
  if (s.outcome === 'conflict')
    return { error: 'Both sides changed. Resolve the conflict below to continue syncing.' };
  return {
    done:
      s.outcome === 'in_sync'
        ? 'Already in sync.'
        : `${s.outcome === 'pushed' ? 'Sent to the issue' : 'Taken from the issue'}: ${s.changed.join(', ') || 'no fields'}.`,
  };
}

export async function setConflictPolicyAction(
  tenantId: string,
  taskId: string,
  linkId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const v = values(fd);
  const r = await api(TrackerLink, `/v1/tracker-links/${enc(linkId)}`, {
    method: 'PATCH',
    body: { conflictPolicy: text(fd, 'conflictPolicy') },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(taskPath(tenantId, taskId));
  if (!r.ok) return rejected(r, v, () => currentLink(tenantId, taskId));
  return { done: `Conflict policy saved (version ${r.data.version}).` };
}

export async function resolveConflictAction(
  tenantId: string,
  taskId: string,
  conflictId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const v = values(fd);
  const r = await api(TrackerConflict, `/v1/tracker-conflicts/${enc(conflictId)}/resolve`, {
    method: 'POST',
    body: { side: text(fd, 'side') },
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  revalidatePath(taskPath(tenantId, taskId));
  if (!r.ok) return rejected(r, v, () => currentLink(tenantId, taskId));
  return {
    done: `Resolved: the ${r.data.resolution === 'platform' ? 'task' : 'issue'} version was kept.`,
  };
}
