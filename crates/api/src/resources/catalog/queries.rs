// Public representations, in the serialization order used by browser ETags.
// Every column in a response is explicitly named. Timestamps use UTC millisecond precision.
macro_rules! doc {
    (department) => { r#"json_build_object(
        'id', d.id,
        'companyId', d.company_id,
        'slug', d.slug,
        'name', d.name,
        'parentDepartmentId', d.parent_department_id,
        'managerUserId', d.manager_user_id,
        'version', d.version,
        'createdAt', to_char(d.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'updatedAt', to_char(d.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"# };
    (product) => { r#"json_build_object(
        'id', p.id,
        'companyId', p.company_id,
        'slug', p.slug,
        'name', p.name,
        'description', p.description,
        'ownerDepartmentId', p.owner_department_id,
        'lifecycle', p.lifecycle,
        'version', p.version,
        'createdAt', to_char(p.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'updatedAt', to_char(p.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"# };
    (application) => { r#"json_build_object(
        'id', a.id,
        'companyId', a.company_id,
        'productId', a.product_id,
        'owningProjectId', a.owning_project_id,
        'owningDepartmentId', a.owning_department_id,
        'slug', a.slug,
        'name', a.name,
        'description', a.description,
        'lifecycleState', a.lifecycle_state,
        'version', a.version,
        'createdAt', to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'updatedAt', to_char(a.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"# };
    (repository) => { r#"json_build_object(
        'id', r.id,
        'applicationId', r.application_id,
        'provider', r.provider,
        'ownerName', r.owner_name,
        'repoName', r.repo_name,
        'sourceSystem', r.source_system,
        'sourceUri', r.source_uri,
        'verificationStatus', r.verification_status,
        'observedAt', to_char(r.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'defaultBranch', r.default_branch,
        'visibility', r.visibility,
        'createdAt', to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"# };
    (interface) => { r#"json_build_object(
        'id', i.id,
        'applicationId', i.application_id,
        'protocol', i.protocol,
        'slug', i.slug,
        'name', i.name,
        'description', i.description,
        'classification', i.classification,
        'sourceRepositoryId', i.source_repository_id,
        'sourcePath', i.source_path,
        'createdAt', to_char(i.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"# };
    (version) => { r#"json_build_object(
        'id', v.id,
        'interfaceId', v.interface_id,
        'applicationId', v.application_id,
        'semanticVersion', v.semantic_version,
        'contractDigest', v.contract_digest,
        'operations', v.operations,
        'environments', v.environments,
        'requiredScopes', v.required_scopes,
        'publishedBy', v.published_by,
        'publishedAt', to_char(v.published_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'lifecycle', v.lifecycle,
        'deprecatedAt', to_char(v.deprecated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'sunsetDate', v.sunset_date,
        'replacementVersionId', v.replacement_version_id,
        'retiredAt', to_char(v.retired_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'lifecycleVersion', v.lifecycle_version)"# };
    (asset) => { r#"json_build_object(
        'id', s.id,
        'owningApplicationId', s.owning_application_id,
        'slug', s.slug,
        'name', s.name,
        'description', s.description,
        'schemaRef', s.schema_ref,
        'classification', s.classification,
        'supportedAccessMethods', s.supported_access_methods,
        'createdAt', to_char(s.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"# };
    (edge) => { r#"json_build_object(
        'id', e.id,
        'consumerApplicationId', e.consumer_application_id,
        'consumerName', c.name,
        'providerApplicationId', e.provider_application_id,
        'providerName', p.name,
        'interfaceId', i.id,
        'interfaceName', i.name,
        'interfaceVersionId', e.interface_version_id,
        'semanticVersion', v.semantic_version,
        'environment', e.environment,
        'provenance', e.provenance,
        'verifiedAt', to_char(e.verified_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'evidenceId', e.evidence_id,
        'createdAt', to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"# };
}
pub(super) const DEPARTMENTS: &str = concat!(
    "SELECT ",
    doc!(department),
    "::text FROM departments d WHERE d.company_id=$1::text::uuid ORDER BY d.name LIMIT 500"
);
pub(super) const PRODUCT: &str = concat!(
    "SELECT ",
    doc!(product),
    "::text FROM products p WHERE p.id=$1::text::uuid"
);

pub(super) const PRODUCTS: &str = concat!("SELECT ",doc!(product),"::text AS body,p.id::text,p.created_at::text AS cursor_ts
    FROM products p WHERE p.company_id=$1::text::uuid
    AND ($2::text IS NULL OR (p.created_at,p.id)>($2::text::timestamptz,$3::text::uuid)) ORDER BY p.created_at,p.id LIMIT $4");
pub(super) const APPLICATIONS: &str = concat!("SELECT ",doc!(application),"::text AS body,a.id::text,a.created_at::text AS cursor_ts
    FROM applications a WHERE a.company_id=$1::text::uuid
    AND ($2::text IS NULL OR (a.created_at,a.id)>($2::text::timestamptz,$3::text::uuid))
    AND ($5::text IS NULL OR a.owning_project_id=$5::text::uuid) ORDER BY a.created_at,a.id LIMIT $4");
pub(super) const APPLICATION: &str = concat!("SELECT json_build_object('application',",doc!(application),",
    'product',json_build_object('id',p.id,'name',p.name),'owningProject',json_build_object('id',j.id,'name',j.name),
    'owningDepartment',CASE WHEN d.id IS NOT NULL THEN json_build_object('id',d.id,'name',d.name) END)::text
    FROM applications a JOIN products p ON a.product_id=p.id JOIN projects j ON a.owning_project_id=j.id
    LEFT JOIN departments d ON a.owning_department_id=d.id WHERE a.id=$1::text::uuid");
pub(in crate::resources) const REPOSITORY: &str = concat!(
    "SELECT ",
    doc!(repository),
    "::text FROM repositories r WHERE r.id=$1::text::uuid"
);
pub(super) const REPOS: &str = concat!(
    "SELECT ",
    doc!(repository),
    "::text FROM repositories r WHERE r.application_id=$1::text::uuid ORDER BY r.created_at"
);
pub(super) const ASSETS: &str = concat!(
    "SELECT ",
    doc!(asset),
    "::text FROM data_assets s WHERE s.owning_application_id=$1::text::uuid ORDER BY s.name"
);
pub(super) const INTERFACES: &str = concat!(
    "SELECT ",
    doc!(interface),
    "::text FROM interfaces i WHERE i.application_id=$1::text::uuid ORDER BY i.name"
);
pub(super) const INTERFACE: &str = concat!(
    "SELECT ",
    doc!(interface),
    "::text AS body, a.name FROM interfaces i JOIN applications a ON a.id=i.application_id WHERE i.id=$1::text::uuid"
);
pub(super) const APP_VERSIONS: &str = concat!(
    "SELECT ",
    doc!(version),
    "::text FROM interface_versions v WHERE v.application_id=$1::text::uuid ORDER BY v.published_at DESC"
);
pub(super) const INTERFACE_VERSIONS: &str = concat!(
    "SELECT ",
    doc!(version),
    "::text FROM interface_versions v WHERE v.interface_id=$1::text::uuid ORDER BY v.published_at DESC"
);
pub(super) const VERSION: &str = concat!("SELECT ",doc!(version),"::text AS body, v.contract::text,
    ARRAY(SELECT e.id::text FROM evidence_records e WHERE e.subject_type='interface_version' AND e.subject_id=v.id ORDER BY e.created_at) AS evidence
    FROM interface_versions v WHERE v.id=$1::text::uuid");
macro_rules! edges {
    ($field:literal) => {concat!("SELECT ",doc!(edge),"::text FROM dependency_edges e
        JOIN applications c ON c.id=e.consumer_application_id JOIN applications p ON p.id=e.provider_application_id
        JOIN interface_versions v ON v.id=e.interface_version_id JOIN interfaces i ON i.id=v.interface_id
        WHERE e.retired_at IS NULL AND ",$field,"=$1::text::uuid ORDER BY e.created_at")};
}
pub(super) const CONSUMES: &str = edges!("e.consumer_application_id");
pub(super) const EDGE: &str = edges!("e.id");
pub(super) const CONSUMED_BY: &str = edges!("e.provider_application_id");
pub(super) const CREATE_DEPARTMENT: &str=concat!("WITH d AS (
  INSERT INTO departments(tenant_id,company_id,slug,name,parent_department_id,manager_user_id)
  SELECT $1::text::uuid,$2::text::uuid,b->>'slug',b->>'name',(b->>'parentDepartmentId')::uuid,(b->>'managerUserId')::uuid
  FROM (SELECT $3::text::jsonb AS b) input RETURNING *)
  SELECT ", doc!(department),"::text FROM d");
pub(super) const CREATE_PRODUCT: &str=concat!("WITH p AS (
  INSERT INTO products(tenant_id,company_id,slug,name,description,owner_department_id,lifecycle)
  SELECT $1::text::uuid,$2::text::uuid,b->>'slug',b->>'name',b->>'description',(b->>'ownerDepartmentId')::uuid,b->>'lifecycle'
  FROM (SELECT $3::text::jsonb AS b) input RETURNING *)
  SELECT ", doc!(product),"::text FROM p");
pub(super) const CREATE_APPLICATION: &str=concat!("WITH a AS (
  INSERT INTO applications(tenant_id,company_id,slug,name,description,product_id,owning_project_id,owning_department_id,lifecycle_state)
  SELECT $1::text::uuid,$2::text::uuid,b->>'slug',b->>'name',b->>'description',(b->>'productId')::uuid,(b->>'owningProjectId')::uuid,(b->>'owningDepartmentId')::uuid,b->>'lifecycleState'
  FROM (SELECT $3::text::jsonb AS b) input RETURNING *)
  SELECT ", doc!(application),"::text FROM a");
pub(super) const DEPARTMENT: &str = concat!(
    "SELECT ",
    doc!(department),
    "::text FROM departments d WHERE d.id=$1::text::uuid"
);
pub(super) const APP_ROW: &str = concat!(
    "SELECT ",
    doc!(application),
    "::text FROM applications a WHERE a.id=$1::text::uuid"
);
pub(super) const UPDATE_DEPARTMENT: &str=concat!("WITH d AS (
  UPDATE departments d SET name=COALESCE(b->>'name',d.name),
    parent_department_id=CASE WHEN b ? 'parentDepartmentId' THEN (b->>'parentDepartmentId')::uuid ELSE d.parent_department_id END,
    manager_user_id=CASE WHEN b ? 'managerUserId' THEN (b->>'managerUserId')::uuid ELSE d.manager_user_id END
  FROM (SELECT $3::text::jsonb AS b) input WHERE d.id=$1::text::uuid AND d.version=$2::bigint RETURNING d.*)
  SELECT ",doc!(department),"::text FROM d");
pub(super) const UPDATE_APPLICATION: &str=concat!("WITH a AS (
  UPDATE applications SET lifecycle_state=$3::text::jsonb->>'lifecycleState' WHERE id=$1::text::uuid AND version=$2::bigint RETURNING *)
  SELECT ",doc!(application),"::text FROM a");
pub(super) const CREATE_INTERFACE: &str=concat!("WITH i AS (
  INSERT INTO interfaces(tenant_id,company_id,application_id,slug,name,description,classification,protocol)
  SELECT $1::text::uuid,$2::text::uuid,$3::text::uuid,b->>'slug',b->>'name',b->>'description',b->>'classification',b->>'protocol'
  FROM (SELECT $4::text::jsonb b) input RETURNING *) SELECT ",doc!(interface),"::text FROM i");
pub(super) const CREATE_ASSET: &str=concat!("WITH s AS (
  INSERT INTO data_assets(tenant_id,company_id,owning_application_id,slug,name,description,schema_ref,classification,supported_access_methods)
  SELECT $1::text::uuid,$2::text::uuid,$3::text::uuid,b->>'slug',b->>'name',b->>'description',b->>'schemaRef',b->>'classification',
      ARRAY(SELECT value FROM jsonb_array_elements_text(b->'supportedAccessMethods') WITH ORDINALITY e(value,pos) GROUP BY value ORDER BY min(pos))
  FROM (SELECT $4::text::jsonb b) input RETURNING *) SELECT ",doc!(asset),"::text FROM s");
pub(super) const REGISTER: &str=concat!("WITH r AS (
  INSERT INTO repositories(tenant_id,company_id,application_id,provider,owner_name,repo_name,source_system,source_uri,created_by)
  VALUES ($1::text::uuid,$2::text::uuid,$3::text::uuid,$4,$5,$6,'manual',$7,$8::text::uuid) RETURNING *)
  SELECT ",doc!(repository),"::text FROM r");
pub(super) const SET_SOURCE: &str=concat!("WITH i AS (UPDATE interfaces SET source_repository_id=$2::text::uuid,source_path=$3 WHERE id=$1::text::uuid RETURNING *)
    SELECT ",doc!(interface),"::text FROM i");
