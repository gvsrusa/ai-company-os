import type { ColumnType, Generated } from 'kysely';
import type { CompanyStatus, MembershipState, ProjectStatus, Role } from '@aicos/domain';

type CreatedAt = ColumnType<Date, never, never>;
type Json = ColumnType<unknown, string, string>;

export interface TenantsTable {
  id: string;
  slug: string;
  name: string;
  created_at: CreatedAt;
}

export interface MembershipsTable {
  tenant_id: string;
  user_id: string;
  role: Role;
  state: Generated<MembershipState>;
  joined_at: CreatedAt;
}

export interface CompaniesTable {
  id: Generated<string>;
  tenant_id: string;
  slug: string;
  name: string;
  status: Generated<CompanyStatus>;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

export interface ProjectsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  slug: string;
  name: string;
  description: Generated<string>;
  status: Generated<ProjectStatus>;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

export interface AuditEventsTable {
  id: Generated<string>;
  tenant_id: string;
  actor_type: 'human' | 'agent' | 'service';
  actor_id: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  correlation_id: string;
  event_metadata: Json;
  created_at: CreatedAt;
}

export interface OutboxEventsTable {
  id: Generated<string>;
  tenant_id: string;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string;
  aggregate_version: number;
  payload: Json;
  created_at: CreatedAt;
  published_at: Date | null;
}

export interface IdempotencyKeysTable {
  user_id: string;
  key: string;
  method: string;
  path: string;
  request_hash: string;
  status_code: number;
  response_body: Json;
  created_at: CreatedAt;
}

type Ro<T> = ColumnType<T, T, never>;
type Env = 'development' | 'staging' | 'production';
type Classification = 'public' | 'internal' | 'confidential' | 'restricted';

export interface DepartmentsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  slug: string;
  name: string;
  created_at: CreatedAt;
}

export interface ProductsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  slug: string;
  name: string;
  description: Generated<string>;
  owner_department_id: string | null;
  lifecycle: Generated<'idea' | 'building' | 'live' | 'maintained' | 'retired'>;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

export interface ApplicationsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  product_id: string;
  owning_project_id: string;
  owning_department_id: string | null;
  slug: string;
  name: string;
  description: Generated<string>;
  lifecycle_state: Generated<'planned' | 'development' | 'live' | 'deprecated' | 'retired'>;
  version: ColumnType<number, never, never>;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, never, never>;
}

export interface RepositoriesTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  application_id: string;
  provider: 'github';
  owner_name: string;
  repo_name: string;
  provider_repo_id: string | null;
  default_branch: string | null;
  visibility: Generated<'public' | 'private' | 'unknown'>;
  source_system: 'manual' | 'github';
  source_uri: string;
  verification_status: Generated<'unverified' | 'verified' | 'stale' | 'unreachable'>;
  observed_at: Date | null;
  created_by: string;
  created_at: CreatedAt;
}

export interface InterfacesTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  application_id: string;
  protocol: Generated<'openapi'>;
  slug: string;
  name: string;
  description: Generated<string>;
  classification: Generated<Classification>;
  created_at: CreatedAt;
}

export interface InterfaceVersionsTable {
  id: Generated<string>;
  tenant_id: Ro<string>;
  company_id: Ro<string>;
  application_id: Ro<string>;
  interface_id: Ro<string>;
  semantic_version: Ro<string>;
  contract_digest: Ro<string>;
  contract: ColumnType<unknown, string, never>;
  operations: ColumnType<unknown, string, never>;
  environments: Ro<Env[]>;
  required_scopes: ColumnType<string[], string[] | undefined, never>;
  published_by: Ro<string>;
  published_at: CreatedAt;
}

export interface DataAssetsTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  owning_application_id: string;
  slug: string;
  name: string;
  description: Generated<string>;
  schema_ref: string | null;
  classification: Generated<Classification>;
  supported_access_methods: ColumnType<string[], string[] | undefined, never>;
  created_at: CreatedAt;
}

export interface EvidenceRecordsTable {
  id: Generated<string>;
  tenant_id: Ro<string>;
  company_id: Ro<string>;
  subject_type: Ro<string>;
  subject_id: Ro<string>;
  evidence_type: Ro<string>;
  origin: Ro<string>;
  artifact_uri: ColumnType<string | null, string | null | undefined, never>;
  content_sha256: ColumnType<string | null, string | null | undefined, never>;
  summary: ColumnType<unknown, string | undefined, never>;
  verifier_id: Ro<string>;
  observed_at: ColumnType<Date, Date | undefined, never>;
  created_at: CreatedAt;
}

export interface DependencyEdgesTable {
  id: Generated<string>;
  tenant_id: string;
  company_id: string;
  consumer_application_id: string;
  provider_application_id: string;
  interface_version_id: string;
  environment: Env;
  provenance:
    'declared' | 'verified_contract' | 'verified_code' | 'observed_runtime' | 'inferred_candidate';
  evidence_id: string | null;
  verified_at: Date | null;
  created_by: string;
  created_at: CreatedAt;
  retired_at: Date | null;
}

/** Tables reachable by the runtime role. `users` is intentionally absent (ADR-0020). */
export interface DB {
  tenants: TenantsTable;
  memberships: MembershipsTable;
  companies: CompaniesTable;
  projects: ProjectsTable;
  audit_events: AuditEventsTable;
  outbox_events: OutboxEventsTable;
  idempotency_keys: IdempotencyKeysTable;
  departments: DepartmentsTable;
  products: ProductsTable;
  applications: ApplicationsTable;
  repositories: RepositoriesTable;
  interfaces: InterfacesTable;
  interface_versions: InterfaceVersionsTable;
  data_assets: DataAssetsTable;
  evidence_records: EvidenceRecordsTable;
  dependency_edges: DependencyEdgesTable;
}
