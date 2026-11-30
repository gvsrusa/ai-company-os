SELECT t.id::text AS task, t.company_id::text AS company, t.project_id::text AS project, t.state AS task_state,
       a.id::text AS agent, a.status AS agent_status, a.worker_pool_id::text AS pool_id,
       pool.name AS pool_name, pool.status AS pool_status,
       coalesce(pool.last_seen_at>now()-interval '120 seconds',false) AS online,
       r.id::text AS repo, r.owner_name AS owner, r.repo_name AS name, r.provider, r.verification_status,
       c.id::text AS connection, c.provider AS connection_provider, c.status AS connection_status, c.credential_ref
FROM tasks t LEFT JOIN agents a ON a.id=$2::text::uuid AND a.company_id=t.company_id
LEFT JOIN worker_pools pool ON pool.id=a.worker_pool_id
LEFT JOIN repositories r ON r.id=coalesce($3::text::uuid,t.repository_id) AND r.company_id=t.company_id
LEFT JOIN connections c ON c.id=r.connection_id AND c.company_id=t.company_id
WHERE t.id=$1::text::uuid
