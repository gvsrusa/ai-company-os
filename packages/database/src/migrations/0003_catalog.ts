import { sql, type Kysely } from 'kysely';

/**
 * M2 application catalog (SAD §7.1, PRD §14.1, LIF-001..005).
 * Every table is tenant- and company-scoped with composite foreign keys, FORCE RLS using the
 * same membership predicate as 0002, and least-privilege grants. Published contract versions
 * and evidence are immutable.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ organization
CREATE TABLE departments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{2,62}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, slug),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id)
);

-- ------------------------------------------------------------------ portfolio
CREATE TABLE products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{2,62}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 2000),
  owner_department_id uuid,
  lifecycle text NOT NULL DEFAULT 'building' CHECK (lifecycle IN ('idea','building','live','maintained','retired')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, slug),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, owner_department_id) REFERENCES departments (tenant_id, company_id, id)
);

CREATE TABLE applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  product_id uuid NOT NULL,
  owning_project_id uuid NOT NULL,
  owning_department_id uuid,
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{2,62}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 2000),
  lifecycle_state text NOT NULL DEFAULT 'development'
    CHECK (lifecycle_state IN ('planned','development','live','deprecated','retired')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, slug),
  FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES products (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, owning_project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, owning_department_id) REFERENCES departments (tenant_id, company_id, id)
);
CREATE INDEX applications_product_idx ON applications (tenant_id, company_id, product_id);

-- External assets carry their authority, source and verification state (LIF-002, NFR-013).
CREATE TABLE repositories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  application_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('github')),
  owner_name text NOT NULL CHECK (owner_name ~ '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$'),
  repo_name text NOT NULL CHECK (repo_name ~ '^[A-Za-z0-9._-]{1,100}$'),
  provider_repo_id text,
  default_branch text,
  visibility text NOT NULL DEFAULT 'unknown' CHECK (visibility IN ('public','private','unknown')),
  source_system text NOT NULL CHECK (source_system IN ('manual','github')),
  source_uri text NOT NULL,
  verification_status text NOT NULL DEFAULT 'unverified'
    CHECK (verification_status IN ('unverified','verified','stale','unreachable')),
  observed_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, provider, owner_name, repo_name),
  FOREIGN KEY (tenant_id, company_id, application_id) REFERENCES applications (tenant_id, company_id, id),
  CHECK (verification_status = 'unverified' OR observed_at IS NOT NULL)
);
CREATE INDEX repositories_app_idx ON repositories (tenant_id, application_id);

CREATE TABLE interfaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  application_id uuid NOT NULL,
  protocol text NOT NULL DEFAULT 'openapi' CHECK (protocol IN ('openapi')),
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{2,62}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 2000),
  classification text NOT NULL DEFAULT 'internal'
    CHECK (classification IN ('public','internal','confidential','restricted')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, application_id, id),
  UNIQUE (tenant_id, application_id, slug),
  FOREIGN KEY (tenant_id, company_id, application_id) REFERENCES applications (tenant_id, company_id, id)
);

-- Immutable, content-addressed contract snapshots (ADR-0022).
CREATE TABLE interface_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  application_id uuid NOT NULL,
  interface_id uuid NOT NULL,
  semantic_version text NOT NULL
    CHECK (semantic_version ~ '^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$'),
  contract_digest text NOT NULL CHECK (contract_digest ~ '^sha256:[0-9a-f]{64}$'),
  contract jsonb NOT NULL,
  operations jsonb NOT NULL,
  environments text[] NOT NULL CHECK (environments <@ ARRAY['development','staging','production']::text[] AND cardinality(environments) > 0),
  required_scopes text[] NOT NULL DEFAULT '{}',
  published_by uuid NOT NULL,
  published_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, application_id, id),
  UNIQUE (tenant_id, interface_id, semantic_version),
  UNIQUE (tenant_id, interface_id, contract_digest),
  FOREIGN KEY (tenant_id, application_id, interface_id) REFERENCES interfaces (tenant_id, application_id, id)
);

CREATE TABLE data_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  owning_application_id uuid NOT NULL,
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{2,62}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 2000),
  schema_ref text,
  classification text NOT NULL DEFAULT 'internal'
    CHECK (classification IN ('public','internal','confidential','restricted')),
  supported_access_methods text[] NOT NULL DEFAULT ARRAY['api']::text[]
    CHECK (supported_access_methods <@ ARRAY['api','event','read_replica','export']::text[]),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, owning_application_id, slug),
  FOREIGN KEY (tenant_id, company_id, owning_application_id) REFERENCES applications (tenant_id, company_id, id)
);

-- Immutable evidence pointing at a real source (PRD §14.1 evidence_records).
CREATE TABLE evidence_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  subject_type text NOT NULL CHECK (subject_type IN ('interface_version','dependency_edge','repository','task','run','capability_request')),
  subject_id uuid NOT NULL,
  evidence_type text NOT NULL CHECK (evidence_type IN ('contract_snapshot','declaration','contract_test','ci_check','pull_request','run_artifact','approval','consumer_test','provider_test')),
  origin text NOT NULL,
  artifact_uri text,
  content_sha256 text CHECK (content_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  verifier_id uuid NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id)
);
CREATE INDEX evidence_subject_idx ON evidence_records (tenant_id, subject_type, subject_id);

-- Typed consumer→provider edges with provenance (LIF-005, SAD §6.4).
CREATE TABLE dependency_edges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  consumer_application_id uuid NOT NULL,
  provider_application_id uuid NOT NULL,
  interface_version_id uuid NOT NULL,
  environment text NOT NULL CHECK (environment IN ('development','staging','production')),
  provenance text NOT NULL CHECK (provenance IN ('declared','verified_contract','verified_code','observed_runtime','inferred_candidate')),
  evidence_id uuid,
  verified_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz,
  UNIQUE (tenant_id, company_id, id),
  CHECK (consumer_application_id <> provider_application_id),
  CHECK ((provenance IN ('verified_contract','verified_code','observed_runtime')) = (verified_at IS NOT NULL)),
  CHECK (provenance = 'inferred_candidate' OR evidence_id IS NOT NULL),
  FOREIGN KEY (tenant_id, company_id, consumer_application_id) REFERENCES applications (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, provider_application_id) REFERENCES applications (tenant_id, company_id, id),
  -- The targeted version must belong to the provider application.
  FOREIGN KEY (tenant_id, provider_application_id, interface_version_id) REFERENCES interface_versions (tenant_id, application_id, id),
  FOREIGN KEY (tenant_id, company_id, evidence_id) REFERENCES evidence_records (tenant_id, company_id, id)
);
CREATE UNIQUE INDEX dependency_edges_active_uniq ON dependency_edges
  (tenant_id, consumer_application_id, provider_application_id, interface_version_id, environment)
  WHERE retired_at IS NULL;
CREATE INDEX dependency_edges_provider_idx ON dependency_edges (tenant_id, provider_application_id) WHERE retired_at IS NULL;
CREATE INDEX dependency_edges_consumer_idx ON dependency_edges (tenant_id, consumer_application_id) WHERE retired_at IS NULL;

-- ------------------------------------------------------------------ triggers
CREATE TRIGGER products_versioned BEFORE UPDATE ON products FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();
CREATE TRIGGER applications_versioned BEFORE UPDATE ON applications FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();

CREATE FUNCTION immutable_row() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are immutable', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END $$;
CREATE TRIGGER interface_versions_immutable BEFORE UPDATE OR DELETE ON interface_versions
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
CREATE TRIGGER evidence_records_immutable BEFORE UPDATE OR DELETE ON evidence_records
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ RLS + grants
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['departments','products','applications','repositories','interfaces',
                           'interface_versions','data_assets','evidence_records','dependency_edges'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL TO app_runtime
      USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
      WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))$p$,
      t || '_runtime', t);
  END LOOP;
END $$;

REVOKE ALL ON departments, products, applications, repositories, interfaces, interface_versions,
  data_assets, evidence_records, dependency_edges FROM PUBLIC, app_runtime;
GRANT SELECT, INSERT ON departments, repositories, interfaces, interface_versions, data_assets,
  evidence_records TO app_runtime;
GRANT SELECT, INSERT, UPDATE (name, description, lifecycle, owner_department_id) ON products TO app_runtime;
GRANT SELECT, INSERT, UPDATE (name, description, lifecycle_state, owning_department_id) ON applications TO app_runtime;
GRANT SELECT, INSERT, UPDATE (retired_at) ON dependency_edges TO app_runtime;
`.execute(db);
}
