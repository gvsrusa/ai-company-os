SELECT t.id,t.company_id,t.project_id,t.title,r.id AS run_id,r.failure_reason,coalesce(r.ended_at,t.updated_at) AS since,
       coalesce(r.initiated_by,t.created_by) AS responsible,m.role,m.state,CASE WHEN r.initiated_by IS NULL THEN 'task_creator' ELSE 'run_initiator' END AS responsibility
FROM tasks t LEFT JOIN LATERAL (SELECT * FROM agent_runs WHERE task_id=t.id ORDER BY created_at DESC,id DESC LIMIT 1)r ON true
LEFT JOIN memberships m ON m.user_id=coalesce(r.initiated_by,t.created_by) AND m.tenant_id=t.tenant_id
WHERE t.state='failed'
