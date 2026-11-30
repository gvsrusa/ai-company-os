SELECT t.id::text,t.title,t.version,t.state,t.repository_id::text,t.assignee_agent_id::text,
       r.owner_name||'/'||r.repo_name AS repo_name,false AS authorized,
       COALESCE(r.provider='github' AND r.verification_status='verified'
                AND c.provider='github' AND c.status='active',false) AS usable
FROM tasks t LEFT JOIN repositories r ON r.id=t.repository_id
LEFT JOIN connections c ON c.id=r.connection_id
WHERE t.project_id=$1::text::uuid AND t.state NOT IN ('accepted','cancelled')
ORDER BY t.created_at,t.id
