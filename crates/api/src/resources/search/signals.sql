WITH ranked AS (
 SELECT s.id,s.title,s.company_id,c.name AS company_name,a.id AS app,a.name AS app_name,p.id AS project,p.name AS project_name,
    s.kind,s.severity,s.status,s.task_id,s.previous_signal_id,s.received_at,s.closed_at,
    CASE WHEN $2='' OR $3::text IS NOT NULL OR lower(s.title)=lower($2) THEN 0 WHEN s.title ILIKE $4 THEN 1 ELSE 2 END AS tier
 FROM signals s JOIN companies c ON c.id=s.company_id AND c.tenant_id=s.tenant_id
 LEFT JOIN applications a ON a.id=s.application_id AND a.tenant_id=s.tenant_id
 LEFT JOIN projects p ON p.id=a.owning_project_id AND p.tenant_id=a.tenant_id
 WHERE s.tenant_id=$1::text::uuid AND ($6::text IS NULL OR s.company_id=$6::text::uuid)
 AND ($7::text IS NULL OR s.status=$7) AND ($8::text IS NULL OR s.severity=$8)
 AND CASE WHEN $3::text IS NOT NULL THEN s.id=$3::text::uuid ELSE $2='' OR s.title ILIKE $5 END
), page AS (
 SELECT * FROM ranked WHERE $9::int IS NULL OR tier>$9 OR (tier=$9 AND (received_at,id)<($10::text::timestamptz,$11::text::uuid))
 ORDER BY tier,received_at DESC,id DESC LIMIT $12
)
SELECT json_build_object('v',1,'tier',tier,'ts',received_at::text,'id',id)::text AS pos,
 json_build_object('kind','signal','id',id,'title',title,
    'match',CASE WHEN $2='' THEN 'state' WHEN tier=0 THEN 'exact' WHEN tier=1 THEN 'prefix' ELSE 'contains' END,
    'identifier',CASE WHEN $3::text IS NOT NULL THEN 'id' END,
    'context',json_build_object('companyId',company_id,'companyName',company_name,'projectId',project,'projectName',project_name,'applicationId',app,'applicationName',app_name,'repositoryId',NULL,'repositoryName',NULL),
    'knowledge',NULL,'requirement',NULL,'pullRequest',NULL,'taskMatch',NULL,'capabilityRequest',NULL,'run',NULL,'planDraft',NULL,
    'signal',json_build_object('kind',kind,'severity',severity,'status',status,'receivedAt',to_char(received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
       'closedAt',to_char(closed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'taskId',task_id,
       'changeRecordCount',(SELECT count(*) FROM change_records cr WHERE cr.tenant_id=$1::text::uuid AND cr.signal_id=page.id),
       'previousSignalId',previous_signal_id,'recurredAsId',(SELECT n.id FROM signals n WHERE n.tenant_id=$1::text::uuid AND n.previous_signal_id=page.id LIMIT 1)),
    'issue',NULL,'updatedAt',to_char(received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text AS doc
FROM page ORDER BY tier,received_at DESC,id DESC
