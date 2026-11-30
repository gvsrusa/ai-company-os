SELECT json_build_object(
  'id', v.id, 'designSystemId', v.design_system_id, 'version', v.semver,
  'tokens', v.tokens, 'components', v.components, 'digest', v.digest, 'publishedBy', v.published_by,
  'createdAt', to_char(v.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'adoptedBy', COALESCE((SELECT json_agg(json_build_object('projectId',p.id,'projectName',p.name) ORDER BY p.name)
    FROM project_design_systems a JOIN projects p ON p.id=a.project_id WHERE a.design_system_version_id=v.id),'[]')
)::text FROM design_system_versions v WHERE v.design_system_id=$1::text::uuid
