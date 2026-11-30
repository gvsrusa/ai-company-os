SELECT w.id::text,w.title,w.state FROM task_dependencies d JOIN tasks w ON w.id=d.task_id
WHERE d.depends_on_task_id=$1::text::uuid AND w.state NOT IN ('accepted','cancelled')
AND NOT EXISTS(SELECT 1 FROM task_dependencies dd JOIN tasks t ON t.id=dd.depends_on_task_id
    WHERE dd.task_id=w.id AND t.state NOT IN ('accepted','cancelled')
      AND NOT EXISTS(SELECT 1 FROM capability_request_links l JOIN capability_requests r ON r.id=l.request_id
          WHERE l.blocked_task_id=dd.task_id AND r.provider_task_id=t.id AND r.state IN ('published','consumer_integration','verified_closed')))
ORDER BY w.created_at
