SELECT t.id,t.company_id,t.project_id,t.title,x.id AS transition_id,x.reason,x.actor_type,x.created_at AS since,
       holder.responsible,m.role,m.state,CASE WHEN x.actor_type='human' THEN 'blocker' ELSE 'task_creator' END AS responsibility
FROM tasks t JOIN LATERAL (SELECT * FROM task_transitions WHERE task_id=t.id AND to_state='blocked' ORDER BY created_at DESC,id DESC LIMIT 1)x ON true
CROSS JOIN LATERAL (SELECT CASE WHEN x.actor_type='human' THEN x.actor_id ELSE t.created_by END AS responsible)holder
LEFT JOIN memberships m ON m.user_id=holder.responsible AND m.tenant_id=t.tenant_id WHERE t.state='blocked'
