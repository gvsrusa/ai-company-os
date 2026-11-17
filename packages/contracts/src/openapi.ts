import { z } from 'zod';
import { createDocument, type ZodOpenApiOperationObject } from 'zod-openapi';

export type OpenApiDocument = ReturnType<typeof createDocument>;
import { ListQuery, Problem, Uuid } from './common.js';
import { Me } from './identity.js';
import { Tenant, TenantCreate } from './tenants.js';
import { Company, CompanyCreate, CompanyPage, CompanyUpdate } from './companies.js';
import { Project, ProjectCreate, ProjectPage } from './projects.js';
import {
  Agent,
  AgentCreate,
  AgentList,
  AgentRun,
  ExecutionPolicy,
  ExecutionPolicyUpdate,
  RunEventList,
  RunStart,
  Task,
  TaskCreate,
  TaskDetail,
  TaskPage,
  TaskTransitionRequest,
} from './runtime.js';
import {
  ApplicationCreate,
  ApplicationDetail,
  ApplicationPage,
  CatalogSearchResult,
  DataAsset,
  DataAssetCreate,
  Department,
  DepartmentCreate,
  DepartmentList,
  DependencyDeclare,
  DependencyEdge,
  Interface,
  InterfaceCreate,
  InterfaceDetail,
  InterfaceVersion,
  InterfaceVersionDetail,
  InterfaceVersionPublish,
  Application,
  Product,
  ProductCreate,
  ProductPage,
  Repository,
  RepositoryRegister,
} from './catalog.js';

const json = <T extends z.ZodType>(schema: T) => ({ content: { 'application/json': { schema } } });
const problem = (description: string) => ({
  description,
  content: { 'application/problem+json': { schema: Problem } },
});
const errors = {
  '400': problem('Validation failed'),
  '401': problem('Unauthenticated'),
  '403': problem('Forbidden'),
  '404': problem('Not found or not disclosed'),
};
const tenantHeader = z.object({
  'x-tenant-id': Uuid.meta({ description: 'Selected tenant; verified against active membership' }),
});
const idempotencyHeader = z.object({
  'idempotency-key': z.string().min(8).max(128).optional(),
});
const etag = {
  ETag: { schema: { type: 'string' as const }, description: 'Quoted record version' },
};

/** Single source of truth for the public M1 route surface (express-style paths). */
export const API_ROUTES = [
  ['get', '/v1/me'],
  ['post', '/v1/tenants'],
  ['get', '/v1/tenants/:tenantId'],
  ['post', '/v1/tenants/:tenantId/companies'],
  ['get', '/v1/tenants/:tenantId/companies'],
  ['get', '/v1/companies/:companyId'],
  ['patch', '/v1/companies/:companyId'],
  ['post', '/v1/companies/:companyId/projects'],
  ['get', '/v1/companies/:companyId/projects'],
  ['get', '/v1/projects/:projectId'],
  ['get', '/health/live'],
  ['post', '/v1/companies/:companyId/departments'],
  ['get', '/v1/companies/:companyId/departments'],
  ['post', '/v1/companies/:companyId/products'],
  ['get', '/v1/companies/:companyId/products'],
  ['get', '/v1/products/:productId'],
  ['post', '/v1/companies/:companyId/applications'],
  ['get', '/v1/companies/:companyId/applications'],
  ['get', '/v1/applications/:applicationId'],
  ['post', '/v1/applications/:applicationId/repositories'],
  ['post', '/v1/applications/:applicationId/interfaces'],
  ['post', '/v1/applications/:applicationId/data-assets'],
  ['post', '/v1/applications/:applicationId/dependencies'],
  ['get', '/v1/interfaces/:interfaceId'],
  ['post', '/v1/interfaces/:interfaceId/versions'],
  ['get', '/v1/interface-versions/:versionId'],
  ['get', '/v1/companies/:companyId/catalog/search'],
  ['post', '/v1/companies/:companyId/agents'],
  ['get', '/v1/companies/:companyId/agents'],
  ['get', '/v1/agents/:agentId'],
  ['get', '/v1/companies/:companyId/execution-policy'],
  ['put', '/v1/companies/:companyId/execution-policy'],
  ['post', '/v1/projects/:projectId/tasks'],
  ['get', '/v1/projects/:projectId/tasks'],
  ['get', '/v1/tasks/:taskId'],
  ['post', '/v1/tasks/:taskId/transitions'],
  ['post', '/v1/tasks/:taskId/runs'],
  ['get', '/v1/agent-runs/:runId'],
  ['get', '/v1/agent-runs/:runId/events'],
  ['post', '/v1/agent-runs/:runId/cancel'],
] as const;

/** Catalog operations share one shape: X-Tenant-Id, optional idempotency, standard errors. */
const tenantGet = (path: Record<string, z.ZodType>, schema: z.ZodType, query?: z.ZodObject) =>
  op({
    requestParams: { path: z.object(path), header: tenantHeader, ...(query ? { query } : {}) },
    responses: { '200': { description: 'OK', ...json(schema) }, ...errors },
  });
const tenantCreate = (path: Record<string, z.ZodType>, body: z.ZodType, schema: z.ZodType) =>
  op({
    requestParams: { path: z.object(path), header: tenantHeader.extend(idempotencyHeader.shape) },
    requestBody: json(body),
    responses: {
      '201': { description: 'Created', ...json(schema) },
      ...errors,
      '409': problem('Conflicts with an existing record'),
      '422': problem('Idempotency key reused with different body'),
    },
  });

const op = (o: ZodOpenApiOperationObject) => ({ security: [{ bearer: [] }], ...o });

export function buildOpenApi(): OpenApiDocument {
  return createDocument({
    openapi: '3.1.0',
    info: { title: 'AI Company OS Control Plane', version: '1.0.0' },
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    },
    paths: {
      '/v1/me': {
        get: op({
          responses: { '200': { description: 'Caller', ...json(Me) }, '401': errors['401'] },
        }),
      },
      '/v1/tenants': {
        post: op({
          requestParams: { header: idempotencyHeader },
          requestBody: json(TenantCreate),
          responses: {
            '201': { description: 'Created', ...json(Tenant) },
            ...errors,
            '409': problem('Slug already used'),
            '422': problem('Idempotency key reused with different body'),
            '429': problem('Rate limited'),
          },
        }),
      },
      '/v1/tenants/{tenantId}': {
        get: op({
          requestParams: { path: z.object({ tenantId: Uuid }) },
          responses: { '200': { description: 'Tenant', ...json(Tenant) }, ...errors },
        }),
      },
      '/v1/tenants/{tenantId}/companies': {
        post: op({
          requestParams: { path: z.object({ tenantId: Uuid }), header: idempotencyHeader },
          requestBody: json(CompanyCreate),
          responses: {
            '201': { description: 'Created', headers: etag, ...json(Company) },
            ...errors,
            '409': problem('Slug already used in tenant'),
            '422': problem('Idempotency key reused with different body'),
          },
        }),
        get: op({
          requestParams: { path: z.object({ tenantId: Uuid }), query: ListQuery },
          responses: { '200': { description: 'Page', ...json(CompanyPage) }, ...errors },
        }),
      },
      '/v1/companies/{companyId}': {
        get: op({
          requestParams: { path: z.object({ companyId: Uuid }), header: tenantHeader },
          responses: {
            '200': { description: 'Company', headers: etag, ...json(Company) },
            ...errors,
          },
        }),
        patch: op({
          requestParams: {
            path: z.object({ companyId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(CompanyUpdate),
          responses: {
            '200': { description: 'Updated', headers: etag, ...json(Company) },
            ...errors,
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/companies/{companyId}/projects': {
        post: op({
          requestParams: {
            path: z.object({ companyId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape),
          },
          requestBody: json(ProjectCreate),
          responses: {
            '201': { description: 'Created', headers: etag, ...json(Project) },
            ...errors,
            '409': problem('Slug already used in company'),
            '422': problem('Idempotency key reused with different body'),
          },
        }),
        get: op({
          requestParams: {
            path: z.object({ companyId: Uuid }),
            header: tenantHeader,
            query: ListQuery,
          },
          responses: { '200': { description: 'Page', ...json(ProjectPage) }, ...errors },
        }),
      },
      '/v1/projects/{projectId}': {
        get: op({
          requestParams: { path: z.object({ projectId: Uuid }), header: tenantHeader },
          responses: {
            '200': { description: 'Project', headers: etag, ...json(Project) },
            ...errors,
          },
        }),
      },
      '/v1/companies/{companyId}/departments': {
        post: tenantCreate({ companyId: Uuid }, DepartmentCreate, Department),
        get: tenantGet({ companyId: Uuid }, DepartmentList),
      },
      '/v1/companies/{companyId}/products': {
        post: tenantCreate({ companyId: Uuid }, ProductCreate, Product),
        get: tenantGet({ companyId: Uuid }, ProductPage, ListQuery),
      },
      '/v1/products/{productId}': { get: tenantGet({ productId: Uuid }, Product) },
      '/v1/companies/{companyId}/applications': {
        post: tenantCreate({ companyId: Uuid }, ApplicationCreate, Application),
        get: tenantGet({ companyId: Uuid }, ApplicationPage, ListQuery),
      },
      '/v1/applications/{applicationId}': {
        get: tenantGet({ applicationId: Uuid }, ApplicationDetail),
      },
      '/v1/applications/{applicationId}/repositories': {
        post: tenantCreate({ applicationId: Uuid }, RepositoryRegister, Repository),
      },
      '/v1/applications/{applicationId}/interfaces': {
        post: tenantCreate({ applicationId: Uuid }, InterfaceCreate, Interface),
      },
      '/v1/applications/{applicationId}/data-assets': {
        post: tenantCreate({ applicationId: Uuid }, DataAssetCreate, DataAsset),
      },
      '/v1/applications/{applicationId}/dependencies': {
        post: tenantCreate({ applicationId: Uuid }, DependencyDeclare, DependencyEdge),
      },
      '/v1/interfaces/{interfaceId}': { get: tenantGet({ interfaceId: Uuid }, InterfaceDetail) },
      '/v1/interfaces/{interfaceId}/versions': {
        post: tenantCreate({ interfaceId: Uuid }, InterfaceVersionPublish, InterfaceVersion),
      },
      '/v1/interface-versions/{versionId}': {
        get: tenantGet({ versionId: Uuid }, InterfaceVersionDetail),
      },
      '/v1/companies/{companyId}/catalog/search': {
        get: tenantGet(
          { companyId: Uuid },
          CatalogSearchResult,
          z.object({ q: z.string().min(2).max(100) }),
        ),
      },
      '/v1/companies/{companyId}/agents': {
        post: tenantCreate({ companyId: Uuid }, AgentCreate, Agent),
        get: tenantGet({ companyId: Uuid }, AgentList),
      },
      '/v1/agents/{agentId}': { get: tenantGet({ agentId: Uuid }, Agent) },
      '/v1/companies/{companyId}/execution-policy': {
        get: tenantGet({ companyId: Uuid }, ExecutionPolicy),
        put: op({
          requestParams: {
            path: z.object({ companyId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(ExecutionPolicyUpdate),
          responses: {
            '200': { description: 'Saved', ...json(ExecutionPolicy) },
            ...errors,
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/projects/{projectId}/tasks': {
        post: tenantCreate({ projectId: Uuid }, TaskCreate, Task),
        get: tenantGet({ projectId: Uuid }, TaskPage, ListQuery),
      },
      '/v1/tasks/{taskId}': { get: tenantGet({ taskId: Uuid }, TaskDetail) },
      '/v1/tasks/{taskId}/transitions': {
        post: op({
          requestParams: {
            path: z.object({ taskId: Uuid }),
            header: tenantHeader.extend({ 'if-match': z.string() }),
          },
          requestBody: json(TaskTransitionRequest),
          responses: {
            '200': { description: 'Transitioned', ...json(Task) },
            ...errors,
            '409': problem('Transition not allowed'),
            '412': problem('Stale version'),
            '428': problem('If-Match required'),
          },
        }),
      },
      '/v1/tasks/{taskId}/runs': {
        post: op({
          requestParams: {
            path: z.object({ taskId: Uuid }),
            header: tenantHeader.extend(idempotencyHeader.shape),
          },
          requestBody: json(RunStart),
          responses: {
            '202': { description: 'Run queued and dispatched', ...json(AgentRun) },
            ...errors,
            '409': problem('Task not ready, run in progress, agent inactive or route not allowed'),
            '503': problem('Execution service unavailable; run not started'),
          },
        }),
      },
      '/v1/agent-runs/{runId}': { get: tenantGet({ runId: Uuid }, AgentRun) },
      '/v1/agent-runs/{runId}/events': {
        get: tenantGet(
          { runId: Uuid },
          RunEventList,
          z.object({ after: z.number().int().optional() }),
        ),
      },
      '/v1/agent-runs/{runId}/cancel': {
        post: op({
          requestParams: { path: z.object({ runId: Uuid }), header: tenantHeader },
          responses: {
            '202': { description: 'Cancellation requested', ...json(AgentRun) },
            ...errors,
            '409': problem('Run already ended'),
          },
        }),
      },
      '/health/live': {
        get: {
          security: [],
          responses: {
            '200': { description: 'Process alive', ...json(z.object({ status: z.literal('ok') })) },
          },
        },
      },
    },
  });
}
