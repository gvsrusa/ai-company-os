import { z } from 'zod';
import { createDocument, type ZodOpenApiOperationObject } from 'zod-openapi';

export type OpenApiDocument = ReturnType<typeof createDocument>;
import { ListQuery, Problem, Uuid } from './common.js';
import { Me } from './identity.js';
import { Tenant, TenantCreate } from './tenants.js';
import { Company, CompanyCreate, CompanyPage, CompanyUpdate } from './companies.js';
import { Project, ProjectCreate, ProjectPage } from './projects.js';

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
] as const;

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
