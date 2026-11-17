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

/** Tables reachable by the runtime role. `users` is intentionally absent (ADR-0020). */
export interface DB {
  tenants: TenantsTable;
  memberships: MembershipsTable;
  companies: CompaniesTable;
  projects: ProjectsTable;
  audit_events: AuditEventsTable;
  outbox_events: OutboxEventsTable;
  idempotency_keys: IdempotencyKeysTable;
}
