'use server';

import { randomUUID } from 'node:crypto';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import type { z } from 'zod';
import {
  Application,
  DataAsset,
  DependencyEdge,
  Interface,
  InterfaceVersion,
  Product,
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
const opt = (s: string) => (s.trim() === '' ? null : s.trim());

async function post<S extends z.ZodType>(
  schema: S,
  path: string,
  tenantId: string,
  body: unknown,
  fd: FormData,
) {
  return api(schema, path, {
    method: 'POST',
    body,
    tenantId,
    idempotencyKey: text(fd, 'idempotencyKey'),
    canWriteCookies: true,
  });
}

export async function createProductAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    slug: text(fd, 'slug').trim(),
    name: text(fd, 'name'),
    description: text(fd, 'description'),
    lifecycle: text(fd, 'lifecycle') || 'building',
  };
  const r = await post(
    Product,
    `/v1/companies/${encodeURIComponent(companyId)}/products`,
    tenantId,
    body,
    fd,
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/c/${companyId}/portfolio`);
  return { done: `Added product ${r.data.name}.` };
}

export async function createApplicationAction(
  tenantId: string,
  companyId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    slug: text(fd, 'slug').trim(),
    name: text(fd, 'name'),
    description: text(fd, 'description'),
    productId: text(fd, 'productId'),
    owningProjectId: text(fd, 'owningProjectId'),
    lifecycleState: text(fd, 'lifecycleState') || 'development',
  };
  const r = await post(
    Application,
    `/v1/companies/${encodeURIComponent(companyId)}/applications`,
    tenantId,
    body,
    fd,
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  redirect(`/t/${tenantId}/a/${r.data.id}`);
}

/**
 * ADR-0158: register an application owned by the project a first-deliverable checklist named.
 * The owning project is the one bound here, never a form field; the API rechecks that it is one
 * of this company's projects and that the caller may write the catalog. On success the founder
 * returns to that project's checklist, which shows what the project owns now.
 */
export async function registerProjectApplicationAction(
  tenantId: string,
  companyId: string,
  projectId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    slug: text(fd, 'slug').trim(),
    name: text(fd, 'name'),
    description: text(fd, 'description'),
    productId: text(fd, 'productId'),
    owningProjectId: projectId,
    lifecycleState: text(fd, 'lifecycleState') || 'development',
  };
  const r = await post(
    Application,
    `/v1/companies/${encodeURIComponent(companyId)}/applications`,
    tenantId,
    body,
    fd,
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  redirect(`/t/${tenantId}/p/${encodeURIComponent(projectId)}?tab=tasks#setup-h`);
}

export async function registerRepositoryAction(
  tenantId: string,
  applicationId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const r = await post(
    Repository,
    `/v1/applications/${encodeURIComponent(applicationId)}/repositories`,
    tenantId,
    { url: text(fd, 'url') },
    fd,
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/a/${applicationId}`);
  return { nextKey: randomUUID(), done: `Registered ${r.data.ownerName}/${r.data.repoName}.` };
}

export async function createInterfaceAction(
  tenantId: string,
  applicationId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const body = {
    slug: text(fd, 'slug').trim(),
    name: text(fd, 'name'),
    description: text(fd, 'description'),
    classification: text(fd, 'classification') || 'internal',
    protocol: text(fd, 'protocol') || 'openapi',
  };
  const r = await post(
    Interface,
    `/v1/applications/${encodeURIComponent(applicationId)}/interfaces`,
    tenantId,
    body,
    fd,
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  redirect(`/t/${tenantId}/i/${r.data.id}`);
}

export async function createDataAssetAction(
  tenantId: string,
  applicationId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const methods = fd
    .getAll('supportedAccessMethods')
    .filter((v): v is string => typeof v === 'string');
  const body = {
    slug: text(fd, 'slug').trim(),
    name: text(fd, 'name'),
    description: text(fd, 'description'),
    schemaRef: opt(text(fd, 'schemaRef')),
    classification: text(fd, 'classification') || 'internal',
    supportedAccessMethods: methods.length ? methods : ['api'],
  };
  const r = await post(
    DataAsset,
    `/v1/applications/${encodeURIComponent(applicationId)}/data-assets`,
    tenantId,
    body,
    fd,
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/a/${applicationId}`);
  return { nextKey: randomUUID(), done: `Registered data asset ${r.data.name}.` };
}

export async function publishVersionAction(
  tenantId: string,
  interfaceId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const raw = text(fd, 'contract');
  let contract: unknown;
  try {
    contract = JSON.parse(raw);
  } catch {
    return {
      error: 'The contract is not valid JSON. Paste the contract document in JSON format.',
      fieldErrors: { contract: 'not valid JSON' },
      values: values(fd),
    };
  }
  const scopes = text(fd, 'requiredScopes')
    .split(/[\s,]+/)
    .filter(Boolean);
  const body = {
    semanticVersion: text(fd, 'semanticVersion').trim(),
    environments: fd.getAll('environments').filter((v): v is string => typeof v === 'string'),
    requiredScopes: scopes,
    contract,
    ...(text(fd, 'changeProposalId').trim()
      ? { changeProposalId: text(fd, 'changeProposalId').trim() }
      : {}),
  };
  const r = await post(
    InterfaceVersion,
    `/v1/interfaces/${encodeURIComponent(interfaceId)}/versions`,
    tenantId,
    body,
    fd,
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/i/${interfaceId}`);
  return {
    nextKey: randomUUID(),
    done: `Published version ${r.data.semanticVersion} (${r.data.contractDigest.slice(0, 19)}…).`,
  };
}

export async function declareConsumerAction(
  tenantId: string,
  interfaceId: string,
  _p: FormState,
  fd: FormData,
): Promise<FormState> {
  const consumer = text(fd, 'consumerApplicationId');
  const body = {
    interfaceVersionId: text(fd, 'interfaceVersionId'),
    environment: text(fd, 'environment'),
  };
  const r = await post(
    DependencyEdge,
    `/v1/applications/${encodeURIComponent(consumer)}/dependencies`,
    tenantId,
    body,
    fd,
  );
  if (!r.ok) return fromProblem(r.problem, values(fd));
  revalidatePath(`/t/${tenantId}/i/${interfaceId}`);
  return {
    nextKey: randomUUID(),
    done: `Recorded ${r.data.consumerName} as a declared consumer of ${r.data.semanticVersion}.`,
  };
}
