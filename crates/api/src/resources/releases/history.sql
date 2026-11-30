FROM (
    SELECT DISTINCT ON (repository_id,revision) * FROM ci_history_loads WHERE application_id=$1::text::uuid
    ORDER BY repository_id,revision,created_at DESC,id DESC
) h ORDER BY date_trunc('milliseconds',h.created_at) DESC,h.repository_id,h.revision LIMIT 50
