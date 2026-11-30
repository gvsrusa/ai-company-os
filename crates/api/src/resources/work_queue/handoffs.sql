SELECT t.id,t.title,t.company_id,t.project_id,i.created_by,i.failed_at,i.failure_reason,a.name AS agent_name,m.role,m.state
FROM tasks t JOIN LATERAL (SELECT * FROM task_run_intents WHERE task_id=t.id ORDER BY created_at DESC,id DESC LIMIT 1)i ON true
JOIN agents a ON a.id=i.agent_id LEFT JOIN memberships m ON m.user_id=i.created_by AND m.tenant_id=t.tenant_id
WHERE t.state NOT IN ('accepted','cancelled') AND i.state='failed'
  AND NOT EXISTS(SELECT 1 FROM agent_runs r WHERE r.task_id=t.id AND r.created_at>i.created_at AND r.id IS DISTINCT FROM i.run_id)
