SELECT json_build_object('id',id,'companyId',company_id,'name',name,'secretRef',secret_ref,'status',status,
  'webhookPath','/webhooks/signals/'||id::text,'createdBy',created_by,'version',version,
  'createdAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text FROM signal_sources
