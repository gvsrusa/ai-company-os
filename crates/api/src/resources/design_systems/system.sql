SELECT json_build_object(
  'id', s.id, 'companyId', s.company_id, 'name', s.name,
  'latestVersion', (SELECT v.semver FROM design_system_versions v WHERE v.design_system_id = s.id
    ORDER BY string_to_array(v.semver, '.')::integer[] DESC LIMIT 1),
  'createdAt', to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text FROM design_systems s
