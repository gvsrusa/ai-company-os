import { z } from 'zod';
import { DisplayName, ListQuery, pageOf, Slug, Timestamp, Uuid, Version } from './common.js';

const Description = z.string().trim().max(2000).default('');
export const Classification = z.enum(['public', 'internal', 'confidential', 'restricted']);
export const Environment = z.enum(['development', 'staging', 'production']);
/**
 * The contract language of an interface (LIF-011, ADR-0044), fixed when the interface is created:
 * an OpenAPI 3.0/3.1 document, an AsyncAPI 2.0–2.6/3.0 JSON document, or one JSON Schema (Draft
 * 2020-12) event payload. Operations are `METHOD /path`, `SEND|RECEIVE <channel>` or
 * `EVENT <name>` respectively.
 */
export const InterfaceProtocol = z.enum(['openapi', 'asyncapi', 'json_schema_event']);
export const Provenance = z.enum([
  'declared',
  'verified_contract',
  'verified_code',
  'observed_runtime',
  'inferred_candidate',
]);
export const VerificationStatus = z.enum(['unverified', 'verified', 'stale', 'unreachable']);

export const DepartmentCreate = z
  .object({
    slug: Slug,
    name: DisplayName,
    /** Parent department in the same company (ORG-002 hierarchy). */
    parentDepartmentId: Uuid.nullable().default(null),
    /** Manager: an active member of the tenant. */
    managerUserId: Uuid.nullable().default(null),
  })
  .strict()
  .meta({ id: 'DepartmentCreate' });
export const DepartmentUpdate = z
  .object({
    name: DisplayName.optional(),
    parentDepartmentId: Uuid.nullable().optional(),
    managerUserId: Uuid.nullable().optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'at least one of name, parentDepartmentId, managerUserId is required',
  })
  .meta({ id: 'DepartmentUpdate' });
export const Department = z
  .object({
    id: Uuid,
    companyId: Uuid,
    slug: Slug,
    name: z.string(),
    parentDepartmentId: Uuid.nullable(),
    managerUserId: Uuid.nullable(),
    version: Version,
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Department' });
export const DepartmentList = z
  .object({ items: z.array(Department) })
  .strict()
  .meta({ id: 'DepartmentList' });

export const ProductLifecycle = z.enum(['idea', 'building', 'live', 'maintained', 'retired']);
export const ProductCreate = z
  .object({
    slug: Slug,
    name: DisplayName,
    description: Description,
    ownerDepartmentId: Uuid.nullable().default(null),
    lifecycle: ProductLifecycle.default('building'),
  })
  .strict()
  .meta({ id: 'ProductCreate' });
export const Product = z
  .object({
    id: Uuid,
    companyId: Uuid,
    slug: Slug,
    name: z.string(),
    description: z.string(),
    ownerDepartmentId: Uuid.nullable(),
    lifecycle: ProductLifecycle,
    version: Version,
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Product' });
export const ProductPage = pageOf(Product).meta({ id: 'ProductPage' });

export const ApplicationLifecycle = z.enum([
  'planned',
  'development',
  'live',
  'deprecated',
  'retired',
]);
export const ApplicationCreate = z
  .object({
    slug: Slug,
    name: DisplayName,
    description: Description,
    productId: Uuid,
    owningProjectId: Uuid,
    owningDepartmentId: Uuid.nullable().default(null),
    lifecycleState: ApplicationLifecycle.default('development'),
  })
  .strict()
  .meta({ id: 'ApplicationCreate' });
export const Application = z
  .object({
    id: Uuid,
    companyId: Uuid,
    productId: Uuid,
    owningProjectId: Uuid,
    owningDepartmentId: Uuid.nullable(),
    slug: Slug,
    name: z.string(),
    description: z.string(),
    lifecycleState: ApplicationLifecycle,
    version: Version,
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Application' });
export const ApplicationPage = pageOf(Application).meta({ id: 'ApplicationPage' });
/**
 * ADR-0158: a company's applications, optionally only those one project owns (`project`), so a
 * form opened for that project can name what it already owns however many applications exist.
 */
export const ApplicationListQuery = ListQuery.extend({ project: Uuid.optional() })
  .strict()
  .meta({ id: 'ApplicationListQuery' });
/**
 * Lifecycle change of an application (If-Match). Forward only: planned → development → live →
 * deprecated → retired; retired is terminal. Reconciliation reports consumers of a retired
 * application's interface versions as stale dependencies (ADR-0037).
 */
export const ApplicationUpdate = z
  .object({ lifecycleState: ApplicationLifecycle })
  .strict()
  .meta({ id: 'ApplicationUpdate' });

/**
 * https://github.com/<owner>/<repo>, or a local git repository file://<LOCAL_GIT_ROOT>/<owner>/<repo>
 * where the deployment allows local repositories (ADR-0037; off in production by default).
 */
export const RepositoryRegister = z
  .object({
    url: z
      .string()
      .trim()
      .max(500)
      .refine(
        (u) =>
          /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}?(?:\.git)?\/?$/.test(
            u,
          ) || /^file:\/\/\/[A-Za-z0-9._~/-]+$/.test(u),
        'must be https://github.com/<owner>/<repository> or file:///<path>',
      ),
  })
  .strict()
  .meta({ id: 'RepositoryRegister' });
export const Repository = z
  .object({
    id: Uuid,
    applicationId: Uuid,
    provider: z.enum(['github', 'local_git']),
    ownerName: z.string(),
    repoName: z.string(),
    sourceSystem: z.enum(['manual', 'github', 'local_git']),
    sourceUri: z.string(),
    verificationStatus: VerificationStatus,
    observedAt: Timestamp.nullable(),
    defaultBranch: z.string().nullable(),
    visibility: z.enum(['public', 'private', 'unknown']),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Repository' });

export const InterfaceCreate = z
  .object({
    slug: Slug,
    name: DisplayName,
    description: Description,
    classification: Classification.default('internal'),
    /** Immutable once the interface exists. */
    protocol: InterfaceProtocol.default('openapi'),
  })
  .strict()
  .meta({ id: 'InterfaceCreate' });

export const ContractOperation = z
  .object({
    method: z.string(),
    path: z.string(),
    operationId: z.string().nullable(),
    summary: z.string().nullable(),
  })
  .strict();

export const InterfaceVersionPublish = z
  .object({
    semanticVersion: z
      .string()
      .regex(
        /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/,
        'must be a semantic version like 1.2.0',
      ),
    environments: z
      .array(Environment)
      .min(1)
      .max(3)
      .refine((v) => new Set(v).size === v.length, 'environments must be unique'),
    requiredScopes: z
      .array(z.string().regex(/^[a-z][a-z0-9_.:-]{1,63}$/))
      .max(50)
      .default([]),
    contract: z.record(z.string(), z.unknown()),
    /** Required when the change is breaking or unknown versus the latest version (LIF-006). */
    changeProposalId: Uuid.optional(),
  })
  .strict()
  .meta({ id: 'InterfaceVersionPublish' });
export const InterfaceVersion = z
  .object({
    id: Uuid,
    interfaceId: Uuid,
    applicationId: Uuid,
    semanticVersion: z.string(),
    contractDigest: z.string(),
    operations: z.array(ContractOperation),
    environments: z.array(Environment),
    requiredScopes: z.array(z.string()),
    publishedBy: Uuid,
    publishedAt: Timestamp,
    /** CAP-015: active → deprecated → retired. Retired versions take no new consumers or grants. */
    lifecycle: z.enum(['active', 'deprecated', 'retired']),
    deprecatedAt: Timestamp.nullable(),
    /** Calendar date (YYYY-MM-DD) after which the version is due to be retired. */
    sunsetDate: z.string().nullable(),
    replacementVersionId: Uuid.nullable(),
    retiredAt: Timestamp.nullable(),
    /** If-Match value for deprecate/retire. */
    lifecycleVersion: Version,
  })
  .strict()
  .meta({ id: 'InterfaceVersion' });
export const InterfaceVersionDetail = InterfaceVersion.extend({
  contract: z.record(z.string(), z.unknown()),
  evidenceIds: z.array(Uuid),
})
  .strict()
  .meta({ id: 'InterfaceVersionDetail' });

export const Interface = z
  .object({
    id: Uuid,
    applicationId: Uuid,
    protocol: InterfaceProtocol,
    slug: Slug,
    name: z.string(),
    description: z.string(),
    classification: Classification,
    /** Where the contract lives in source; reconciliation compares it (LIF-010). */
    sourceRepositoryId: Uuid.nullable(),
    sourcePath: z.string().nullable(),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Interface' });

/** A repository-relative path: safe segments, no empty, `.` or `..` segments. */
export const RepositoryPath = z
  .string()
  .min(1)
  .max(300)
  .regex(
    /^[A-Za-z0-9_@+=,~][A-Za-z0-9._@+=,~-]*(?:\/[A-Za-z0-9_@+=,~][A-Za-z0-9._@+=,~-]*)*$/,
    'must be a repository-relative path of safe segments',
  );
/** Registers (or clears, with both null) where an interface's contract lives in source. */
export const InterfaceSourceUpdate = z
  .object({
    sourceRepositoryId: Uuid.nullable(),
    sourcePath: RepositoryPath.nullable(),
  })
  .strict()
  .refine((v) => (v.sourceRepositoryId === null) === (v.sourcePath === null), {
    message: 'sourceRepositoryId and sourcePath are set together or cleared together',
    path: ['sourcePath'],
  })
  // Published contracts are JSON OpenAPI documents; a YAML source cannot be compared with them.
  .refine((v) => v.sourcePath === null || v.sourcePath.toLowerCase().endsWith('.json'), {
    message: 'must be a JSON OpenAPI document (.json); YAML sources are not supported',
    path: ['sourcePath'],
  })
  .meta({ id: 'InterfaceSourceUpdate' });
export const InterfaceDetail = Interface.extend({
  applicationName: z.string(),
  versions: z.array(InterfaceVersion),
})
  .strict()
  .meta({ id: 'InterfaceDetail' });

export const AccessMethod = z.enum(['api', 'event', 'read_replica', 'export']);
export const DataAssetCreate = z
  .object({
    slug: Slug,
    name: DisplayName,
    description: Description,
    schemaRef: z.string().trim().max(500).nullable().default(null),
    classification: Classification.default('internal'),
    supportedAccessMethods: z.array(AccessMethod).min(1).max(4).default(['api']),
  })
  .strict()
  .meta({ id: 'DataAssetCreate' });
export const DataAsset = z
  .object({
    id: Uuid,
    owningApplicationId: Uuid,
    slug: Slug,
    name: z.string(),
    description: z.string(),
    schemaRef: z.string().nullable(),
    classification: Classification,
    supportedAccessMethods: z.array(AccessMethod),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'DataAsset' });

export const DependencyDeclare = z
  .object({ interfaceVersionId: Uuid, environment: Environment })
  .strict()
  .meta({ id: 'DependencyDeclare' });
export const DependencyEdge = z
  .object({
    id: Uuid,
    consumerApplicationId: Uuid,
    consumerName: z.string(),
    providerApplicationId: Uuid,
    providerName: z.string(),
    interfaceId: Uuid,
    interfaceName: z.string(),
    interfaceVersionId: Uuid,
    semanticVersion: z.string(),
    environment: Environment,
    provenance: Provenance,
    verifiedAt: Timestamp.nullable(),
    evidenceId: Uuid.nullable(),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'DependencyEdge' });

export const ApplicationDetail = z
  .object({
    application: Application,
    product: z.object({ id: Uuid, name: z.string() }).strict(),
    owningProject: z.object({ id: Uuid, name: z.string() }).strict(),
    owningDepartment: z.object({ id: Uuid, name: z.string() }).strict().nullable(),
    repositories: z.array(Repository),
    interfaces: z.array(Interface.extend({ versions: z.array(InterfaceVersion) }).strict()),
    dataAssets: z.array(DataAsset),
    consumes: z.array(DependencyEdge),
    consumedBy: z.array(DependencyEdge),
  })
  .strict()
  .meta({ id: 'ApplicationDetail' });

export const CatalogSearchQuery = z.object({ q: z.string().trim().min(2).max(100) }).strict();
export const CatalogHit = z
  .object({
    kind: z.enum(['application', 'interface', 'operation', 'data_asset']),
    applicationId: Uuid,
    applicationName: z.string(),
    owningProjectId: Uuid,
    owningProjectName: z.string(),
    title: z.string(),
    interfaceId: Uuid.nullable(),
    interfaceVersionId: Uuid.nullable(),
    semanticVersion: z.string().nullable(),
    method: z.string().nullable(),
    path: z.string().nullable(),
    classification: Classification.nullable(),
  })
  .strict()
  .meta({ id: 'CatalogHit' });
/**
 * `coverage` is always `registered_only`: the catalog cannot prove that something does NOT
 * exist outside what was registered (SAD §13.2A).
 */
export const CatalogSearchResult = z
  .object({
    items: z.array(CatalogHit),
    truncated: z.boolean(),
    coverage: z.literal('registered_only'),
  })
  .strict()
  .meta({ id: 'CatalogSearchResult' });
