SELECT c.id,c.version,c.reason,c.detected_at,c.company_id,c.link_id,c.task_id,t.project_id,t.title,
       l.issue_number,l.issue_url,r.owner_name||'/'||r.repo_name AS repository
FROM tracker_conflicts c
JOIN tracker_links l ON l.id=c.link_id AND l.tenant_id=c.tenant_id AND l.task_id=c.task_id
JOIN tasks t ON t.id=c.task_id AND t.tenant_id=c.tenant_id
JOIN repositories r ON r.id=l.repository_id
WHERE c.status='open'
