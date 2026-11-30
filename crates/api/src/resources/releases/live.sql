SELECT json_build_object('deploymentId',d.id,'applicationId',d.application_id,'environment',d.environment,
    'live',(SELECT json_build_object('deploymentId',l.id,'revision',l.revision,
        'finishedAt',to_char(l.finished_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        FROM deployments l WHERE l.tenant_id=d.tenant_id AND l.application_id=d.application_id AND l.environment=d.environment AND l.status='succeeded'
        ORDER BY l.finished_at DESC NULLS LAST,l.created_at DESC,l.id DESC LIMIT 1))::text AS doc
FROM deployments d WHERE d.id=$1::text::uuid
