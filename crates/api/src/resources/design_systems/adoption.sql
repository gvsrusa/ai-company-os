SELECT json_build_object(
  'projectId',p.id,'configured',a.id IS NOT NULL,'designSystemId',s.id,'designSystemName',s.name,
  'designSystemVersionId',v.id,'semver',v.semver,'adoptedBy',a.adopted_by,
  'adoptedAt',to_char(a.adopted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'version',coalesce(a.version,0)
)::text FROM projects p LEFT JOIN project_design_systems a ON a.project_id=p.id
LEFT JOIN design_system_versions v ON v.id=a.design_system_version_id
LEFT JOIN design_systems s ON s.id=v.design_system_id WHERE p.id=$1::text::uuid
