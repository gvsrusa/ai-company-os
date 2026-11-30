SELECT t.id,t.title,t.company_id,t.project_id,i.id AS intent_id,i.agent_id,i.created_by,i.expires_at,a.name AS agent_name,m.role,m.state,
       b.id AS blocker_id,b.title AS blocker_title,b.state AS blocker_state,b.n
FROM task_run_intents i JOIN tasks t ON t.id=i.task_id JOIN agents a ON a.id=i.agent_id
LEFT JOIN memberships m ON m.user_id=i.created_by AND m.tenant_id=t.tenant_id
JOIN LATERAL (SELECT du.id,du.title,du.state,count(*) OVER () AS n FROM task_dependencies dd JOIN tasks du ON du.id=dd.depends_on_task_id
    WHERE dd.task_id=t.id AND du.state NOT IN ('accepted','cancelled')
    AND NOT EXISTS(SELECT 1 FROM capability_request_links l JOIN capability_requests c ON c.id=l.request_id
                   WHERE l.blocked_task_id=t.id AND c.provider_task_id=du.id AND c.state IN ('published','consumer_integration','verified_closed'))
    ORDER BY dd.created_at,du.id LIMIT 1)b ON true
WHERE i.state='active' AND i.run_id IS NULL AND i.expires_at<=now() AND t.state NOT IN ('accepted','cancelled')
