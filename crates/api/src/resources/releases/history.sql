SELECT json_build_object(
    'id', h.id,
    'repositoryId', h.repository_id,
    'revision', h.revision,
    'buildId', h.build_id,
    'deploymentId', h.deployment_id,
    'result', h.result,
    'listing', h.listing,
    'attempts', h.attempts,
    'requests', h.requests,
    'recorded', h.recorded,
    'updated', h.updated,
    'loadedBy', h.loaded_by,
    'observedAt', to_char(h.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text AS doc FROM (
    SELECT DISTINCT ON (repository_id,revision) * FROM ci_history_loads WHERE application_id=$1::text::uuid
    ORDER BY repository_id,revision,created_at DESC,id DESC
) h ORDER BY date_trunc('milliseconds',h.created_at) DESC,h.repository_id,h.revision LIMIT 50
