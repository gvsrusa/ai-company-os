SELECT json_build_object(
    'id', b.id,
    'companyId', b.company_id,
    'applicationId', b.application_id,
    'repositoryId', b.repository_id,
    'revision', b.revision,
    'source', b.source,
    'externalId', b.external_id,
    'runAttempt', b.run_attempt,
    'name', b.name,
    'status', b.status,
    'conclusion', b.conclusion,
    'url', b.url,
    'startedAt', to_char(b.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'finishedAt', to_char(b.finished_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'recordedBy', b.recorded_by,
    'artifacts', (SELECT coalesce(json_agg(artifact ORDER BY name),'[]'::json) FROM (SELECT a.name, json_build_object(
    'id', a.id,
    'buildId', a.build_id,
    'name', a.name,
    'digest', a.digest,
    'kind', a.kind,
    'uri', a.uri,
    'createdAt', to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
) AS artifact FROM artifacts_built a WHERE a.tenant_id=b.tenant_id AND a.build_id=b.id) sorted_artifacts),
    'createdAt', to_char(b.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', to_char(b.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text AS doc FROM builds b
WHERE CASE WHEN $2 THEN b.id=$1::text::uuid ELSE b.application_id=$1::text::uuid END
ORDER BY b.created_at DESC,b.id DESC LIMIT 100
