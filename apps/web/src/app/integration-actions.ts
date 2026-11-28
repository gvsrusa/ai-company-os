'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { ApprovalRequest, Connection, EventSubscription } from '@aicos/contracts';
import { api } from '@/server/api';
import { fromProblem, text, type FormState } from '@/server/forms';

const values = (fd: FormData) => {
  const v: Record<string, string> = {};
  for (const [k, val] of fd.entries())
    if (typeof val === 'string' && !k.startsWith('$') && k !== 'idempotencyKey') v[k] = val;
  return v;
};
const list = (s: string) =>
  s
    .split(/[\n,]/)
    .map((l) => l.trim())
    .filter(Boolean);
const page = (tenantId: string, companyId: string) => `/t/${tenantId}/c/${companyId}/integrations`;

/** REST, MCP and database connections (ADR-0036). */
export async function createIntegrationAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const provider = text(fd, 'provider');
  const url = text(fd, 'url').trim();
  const config =
    provider === 'http'
      ? { baseUrl: url, allowedPaths: list(text(fd, 'allowedPaths')) }
      : provider === 'mcp'
        ? { endpointUrl: url }
        : {};
  const credentialRef = text(fd, 'credentialRef').trim();
  const body = {
    provider,
    alias: text(fd, 'alias').trim(),
    displayName: text(fd, 'displayName'),
    config,
    ...(credentialRef ? { credentialRef } : {}),
    allowPrivateNetwork: fd.getAll('allowPrivateNetwork').includes('yes'),
  };
  const r = await api(Connection, `/v1/companies/${encodeURIComponent(companyId)}/connections`, {
    method: 'POST',
    body,
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
  if (!r.ok) {
    // Config errors are reported on the field the form shows.
    const errors = r.problem.errors?.map((e) =>
      e.path.startsWith('config')
        ? { ...e, path: e.path.startsWith('config.allowedPaths') ? 'allowedPaths' : 'url' }
        : e,
    );
    return fromProblem({ ...r.problem, ...(errors ? { errors } : {}) }, values(fd));
  }
  revalidatePath(page(tenantId, companyId));
  return { nextKey: randomUUID(), done: `Added ${r.data.displayName}. Verify it to check access.` };
}

export async function revokeConnectionAction(
  tenantId: string,
  companyId: string,
  connectionId: string,
  version: number,
  _p: FormState,
): Promise<FormState> {
  const r = await api(Connection, `/v1/connections/${encodeURIComponent(connectionId)}/revoke`, {
    method: 'POST',
    body: {},
    tenantId,
    ifMatch: version,
    canWriteCookies: true,
  });
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(page(tenantId, companyId));
  return { done: `Revoked ${r.data.displayName}. Its tools are no longer available to agents.` };
}

export async function setToolPolicyAction(
  tenantId: string,
  companyId: string,
  connectionId: string,
  version: number,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const readOnlyTools = fd
    .getAll('readOnlyTools')
    .filter((x): x is string => typeof x === 'string');
  const r = await api(
    Connection,
    `/v1/connections/${encodeURIComponent(connectionId)}/tool-policy`,
    {
      method: 'PUT',
      body: { readOnlyTools },
      tenantId,
      ifMatch: version,
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(page(tenantId, companyId));
  return {
    done: `Saved: ${readOnlyTools.length} read-only tool(s); every other tool needs approval.`,
  };
}

export async function requestExportAction(
  tenantId: string,
  connectionId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    ApprovalRequest,
    `/v1/connections/${encodeURIComponent(connectionId)}/exports`,
    {
      method: 'POST',
      body: { query: text(fd, 'query'), reason: text(fd, 'reason') },
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  return {
    nextKey: randomUUID(),
    done: `Export requested. It runs only after approval (request ${r.data.id.slice(0, 8)} in Approvals).`,
  };
}

export async function createSubscriptionAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await api(
    EventSubscription,
    `/v1/companies/${encodeURIComponent(companyId)}/event-subscriptions`,
    {
      method: 'POST',
      body: {
        name: text(fd, 'name'),
        eventTypes: list(text(fd, 'eventTypes')),
        targetUrl: text(fd, 'targetUrl').trim(),
        secretRef: text(fd, 'secretRef').trim(),
      },
      tenantId,
      idempotencyKey: text(fd, 'idempotencyKey'),
      canWriteCookies: true,
    },
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(page(tenantId, companyId));
  return { nextKey: randomUUID(), done: `Subscribed ${r.data.name}.` };
}

export async function revokeSubscriptionAction(
  tenantId: string,
  companyId: string,
  subscriptionId: string,
  version: number,
  _p: FormState,
): Promise<FormState> {
  const r = await api(
    EventSubscription,
    `/v1/event-subscriptions/${encodeURIComponent(subscriptionId)}/revoke`,
    { method: 'POST', body: {}, tenantId, ifMatch: version, canWriteCookies: true },
  );
  if (!r.ok) return fromProblem(r.problem, {});
  revalidatePath(page(tenantId, companyId));
  return { done: `Revoked ${r.data.name}.` };
}
