SELECT r.id::text,r.agent_id::text,a.name,r.state,(extract(epoch FROM r.created_at)*1000000)::bigint::text AS us,
       to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created,
       to_char(r.ended_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ended,
       NOT EXISTS(SELECT 1 FROM agent_runs n WHERE n.task_id=r.task_id AND (n.created_at,n.id)>(r.created_at,r.id)) AS latest
FROM agent_runs r JOIN agents a ON a.id=r.agent_id WHERE r.task_id=$1::text::uuid
    AND ($2::text IS NULL OR (extract(epoch FROM r.created_at)*1000000,r.id)<($2::text::numeric,$3::text::uuid))
ORDER BY r.created_at DESC,r.id DESC LIMIT $4
