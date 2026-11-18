import type { Selectable } from 'kysely';
import type { z } from 'zod';
import type {
  Application,
  DataAsset,
  Department,
  DependencyEdge,
  Interface,
  InterfaceVersion,
  Product,
  Repository,
  ContractOperation,
} from '@aicos/contracts';
import type {
  ApplicationsTable,
  DataAssetsTable,
  DepartmentsTable,
  InterfacesTable,
  InterfaceVersionsTable,
  ProductsTable,
  RepositoriesTable,
} from '@aicos/database';

const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);

export const toDepartment = (r: Selectable<DepartmentsTable>): z.infer<typeof Department> => ({
  id: r.id,
  companyId: r.company_id,
  slug: r.slug,
  name: r.name,
  parentDepartmentId: r.parent_department_id,
  managerUserId: r.manager_user_id,
  version: r.version,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

export const toProduct = (r: Selectable<ProductsTable>): z.infer<typeof Product> => ({
  id: r.id,
  companyId: r.company_id,
  slug: r.slug,
  name: r.name,
  description: r.description,
  ownerDepartmentId: r.owner_department_id,
  lifecycle: r.lifecycle,
  version: r.version,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

export const toApplication = (r: Selectable<ApplicationsTable>): z.infer<typeof Application> => ({
  id: r.id,
  companyId: r.company_id,
  productId: r.product_id,
  owningProjectId: r.owning_project_id,
  owningDepartmentId: r.owning_department_id,
  slug: r.slug,
  name: r.name,
  description: r.description,
  lifecycleState: r.lifecycle_state,
  version: r.version,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

export const toRepository = (r: Selectable<RepositoriesTable>): z.infer<typeof Repository> => ({
  id: r.id,
  applicationId: r.application_id,
  provider: r.provider,
  ownerName: r.owner_name,
  repoName: r.repo_name,
  sourceSystem: r.source_system,
  sourceUri: r.source_uri,
  verificationStatus: r.verification_status,
  observedAt: isoOrNull(r.observed_at),
  defaultBranch: r.default_branch,
  visibility: r.visibility,
  createdAt: iso(r.created_at),
});

export const toInterface = (r: Selectable<InterfacesTable>): z.infer<typeof Interface> => ({
  id: r.id,
  applicationId: r.application_id,
  protocol: r.protocol,
  slug: r.slug,
  name: r.name,
  description: r.description,
  classification: r.classification,
  sourceRepositoryId: r.source_repository_id,
  sourcePath: r.source_path,
  createdAt: iso(r.created_at),
});

export const toInterfaceVersion = (
  r: Omit<Selectable<InterfaceVersionsTable>, 'contract'>,
): z.infer<typeof InterfaceVersion> => ({
  id: r.id,
  interfaceId: r.interface_id,
  applicationId: r.application_id,
  semanticVersion: r.semantic_version,
  contractDigest: r.contract_digest,
  operations: r.operations as z.infer<typeof ContractOperation>[],
  environments: r.environments,
  requiredScopes: r.required_scopes,
  publishedBy: r.published_by,
  publishedAt: iso(r.published_at),
  lifecycle: r.lifecycle,
  deprecatedAt: r.deprecated_at ? iso(r.deprecated_at) : null,
  sunsetDate: r.sunset_date,
  replacementVersionId: r.replacement_version_id,
  retiredAt: r.retired_at ? iso(r.retired_at) : null,
  lifecycleVersion: r.lifecycle_version,
});

export const toDataAsset = (r: Selectable<DataAssetsTable>): z.infer<typeof DataAsset> => ({
  id: r.id,
  owningApplicationId: r.owning_application_id,
  slug: r.slug,
  name: r.name,
  description: r.description,
  schemaRef: r.schema_ref,
  classification: r.classification,
  supportedAccessMethods: r.supported_access_methods as z.infer<
    typeof DataAsset
  >['supportedAccessMethods'],
  createdAt: iso(r.created_at),
});

export interface EdgeRow {
  id: string;
  consumer_application_id: string;
  consumer_name: string;
  provider_application_id: string;
  provider_name: string;
  interface_id: string;
  interface_name: string;
  interface_version_id: string;
  semantic_version: string;
  environment: 'development' | 'staging' | 'production';
  provenance: z.infer<typeof DependencyEdge>['provenance'];
  verified_at: Date | null;
  evidence_id: string | null;
  created_at: Date;
}

export const toEdge = (r: EdgeRow): z.infer<typeof DependencyEdge> => ({
  id: r.id,
  consumerApplicationId: r.consumer_application_id,
  consumerName: r.consumer_name,
  providerApplicationId: r.provider_application_id,
  providerName: r.provider_name,
  interfaceId: r.interface_id,
  interfaceName: r.interface_name,
  interfaceVersionId: r.interface_version_id,
  semanticVersion: r.semantic_version,
  environment: r.environment,
  provenance: r.provenance,
  verifiedAt: isoOrNull(r.verified_at),
  evidenceId: r.evidence_id,
  createdAt: iso(r.created_at),
});
