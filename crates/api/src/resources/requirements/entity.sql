json_build_object(
  'id',r.id,'projectId',r.project_id,'companyId',r.company_id,'key',r.key,
  'statement',r.statement,'rationale',r.rationale,'status',r.status,
  'supersession',CASE WHEN r.status = 'superseded' THEN coalesce(r.supersession,'unspecified') END,
  'supersessionReason',r.supersession_reason,'replacesId',r.replaces_id,'createdBy',r.created_by,
  'version',r.version,
  'createdAt',to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'updatedAt',to_char(r.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text AS entity
