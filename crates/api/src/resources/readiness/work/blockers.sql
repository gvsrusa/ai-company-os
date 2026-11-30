SELECT t.id::text, t.title, t.version, t.repository_id::text, t.assignee_agent_id::text,
       r.owner_name || '/' || r.repo_name AS repo_name,
       COALESCE(r.verification_status = 'verified' AND r.provider = 'github'
           AND c.provider = 'github' AND c.status = 'active', false) AS usable,
       EXISTS (SELECT 1 FROM task_run_intents i WHERE i.task_id = t.id AND i.state = 'active'
               AND i.run_id IS NULL AND i.expires_at > now()) AS authorized
FROM tasks t JOIN repositories r ON r.id = t.repository_id
JOIN applications a ON a.id = r.application_id AND a.owning_project_id = t.project_id
LEFT JOIN connections c ON c.id = r.connection_id
WHERE t.company_id = $1::text::uuid AND t.state = 'ready' AND t.id = ANY ($2::text[]::uuid[])
