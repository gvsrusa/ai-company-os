SELECT json_build_object(
  'id', b.id, 'companyId', b.company_id, 'name', b.name, 'description', b.description,
  'createdBy', b.created_by, 'createdAt', to_char(b.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'latestVersion', (SELECT max(number) FROM blueprint_versions WHERE blueprint_id=b.id)
)::text FROM blueprints b
