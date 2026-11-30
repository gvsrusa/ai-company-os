SELECT json_build_object(
  'id',v.id,'blueprintId',v.blueprint_id,'number',v.number,'digest',v.digest,
  'capturedFromCompanyId',v.captured_from_company_id,'createdBy',v.created_by,
  'createdAt',to_char(v.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text AS summary,v.content::text FROM blueprint_versions v
