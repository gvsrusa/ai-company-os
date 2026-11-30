SELECT p.company_id::text, COALESCE(n.version, 0) AS version, n.task_id::text,
       n.updated_by::text, n.cleared_state, t.title, t.state, t.version AS task_version,
       to_char(n.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at,
       (SELECT m.display_name FROM auth.tenant_members() m WHERE m.user_id = n.updated_by) AS display_name
FROM projects p LEFT JOIN project_next_tasks n ON n.project_id = p.id
LEFT JOIN tasks t ON t.id = n.task_id
WHERE p.id = $1::text::uuid
