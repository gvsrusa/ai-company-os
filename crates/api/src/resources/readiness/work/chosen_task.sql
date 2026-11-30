SELECT t.id::text, t.title, t.version, t.repository_id::text, t.assignee_agent_id::text,
       r.owner_name || '/' || r.repo_name AS repo_name, a.owning_project_id::text, false AS usable,
       EXISTS (SELECT 1 FROM task_run_intents i WHERE i.task_id = t.id AND i.state = 'active'
               AND i.run_id IS NULL AND i.expires_at > now()) AS authorized
FROM tasks t LEFT JOIN repositories r ON r.id = t.repository_id
LEFT JOIN applications a ON a.id = r.application_id
WHERE t.id = $1::text::uuid AND t.project_id = $2::text::uuid
