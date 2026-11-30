SELECT r.id,r.company_id,r.project_id,t.title,c.workflow_status,r.cancel_requested_at,c.unknown_since,
       c.last_checked_at,c.checks,c.revision,coalesce(c.unknown_since,c.last_checked_at,r.created_at) AS since
FROM agent_runs r
JOIN run_outcome_checks c ON c.run_id=r.id AND c.tenant_id=r.tenant_id
JOIN tasks t ON t.id=r.task_id AND t.tenant_id=r.tenant_id
WHERE r.state IN ('queued','running') AND c.state='unknown' AND c.workflow_status IN ('NOT_FOUND','UNREACHABLE')
