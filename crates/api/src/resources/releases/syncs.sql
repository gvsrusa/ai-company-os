SELECT json_build_object(
    'id', s.id,
    'repositoryId', s.repository_id,
    'result', s.result,
    'revisions', s.revisions,
    'recorded', s.recorded,
    'updated', s.updated,
    'syncedBy', s.synced_by,
    'observedAt', to_char(s.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text AS doc FROM (
    SELECT DISTINCT ON (repository_id) * FROM build_syncs WHERE application_id=$1::text::uuid
    ORDER BY repository_id,created_at DESC,id DESC
) s ORDER BY date_trunc('milliseconds',s.created_at) DESC,s.repository_id
