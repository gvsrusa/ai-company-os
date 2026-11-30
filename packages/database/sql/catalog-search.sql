WITH search AS (
  SELECT '%' || replace(replace(replace($2::text, chr(92), chr(92)||chr(92)), '%', chr(92)||'%'), '_', chr(92)||'_') || '%' AS pattern
), apps AS (
  SELECT a.id, a.name, a.slug, a.description, p.id AS project_id, p.name AS project_name
  FROM applications a JOIN projects p ON p.id = a.owning_project_id
  WHERE a.company_id = $1::text::uuid
),
latest AS (
  SELECT DISTINCT ON (v.interface_id) v.* FROM interface_versions v
  WHERE v.company_id = $1::text::uuid
  ORDER BY v.interface_id, v.published_at DESC
)
SELECT row_to_json(hit)::text AS document
FROM (SELECT kind, "applicationId", "applicationName", "owningProjectId", "owningProjectName",
             title, "interfaceId", "interfaceVersionId", "semanticVersion", method, path, classification
      FROM (
  SELECT 'application' AS kind, a.id AS "applicationId", a.name AS "applicationName",
         a.project_id AS "owningProjectId", a.project_name AS "owningProjectName", a.name AS title,
         NULL::uuid AS "interfaceId", NULL::uuid AS "interfaceVersionId", NULL AS "semanticVersion",
         NULL AS method, NULL AS path, NULL AS classification, 1 AS rank
  FROM apps a WHERE a.name ILIKE (SELECT pattern FROM search) OR a.slug ILIKE (SELECT pattern FROM search) OR a.description ILIKE (SELECT pattern FROM search)
  UNION ALL
  SELECT 'interface', a.id, a.name, a.project_id, a.project_name, i.name,
         i.id, l.id, l.semantic_version, NULL, NULL, i.classification, 2
  FROM interfaces i JOIN apps a ON a.id = i.application_id LEFT JOIN latest l ON l.interface_id = i.id
  WHERE i.name ILIKE (SELECT pattern FROM search) OR i.slug ILIKE (SELECT pattern FROM search) OR i.description ILIKE (SELECT pattern FROM search)
  UNION ALL
  SELECT 'operation', a.id, a.name, a.project_id, a.project_name,
         coalesce(op->>'summary', op->>'operationId', (op->>'method') || ' ' || (op->>'path')),
         i.id, l.id, l.semantic_version, op->>'method', op->>'path', i.classification, 3
  FROM latest l JOIN interfaces i ON i.id = l.interface_id JOIN apps a ON a.id = l.application_id,
       jsonb_array_elements(l.operations) op
  WHERE op->>'path' ILIKE (SELECT pattern FROM search) OR op->>'operationId' ILIKE (SELECT pattern FROM search) OR op->>'summary' ILIKE (SELECT pattern FROM search)
  UNION ALL
  SELECT 'data_asset', a.id, a.name, a.project_id, a.project_name, d.name,
         NULL, NULL, NULL, NULL, NULL, d.classification, 4
  FROM data_assets d JOIN apps a ON a.id = d.owning_application_id
  WHERE d.name ILIKE (SELECT pattern FROM search) OR d.slug ILIKE (SELECT pattern FROM search) OR d.description ILIKE (SELECT pattern FROM search)
) hits
ORDER BY rank, title
LIMIT $3::bigint) hit
