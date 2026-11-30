SELECT ranked.*,to_char(last_activity AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS activity
FROM (SELECT p.id::text,p.name,p.company_id::text,c.name AS company_name,
      GREATEST(p.updated_at,(SELECT max(t.updated_at) FROM tasks t WHERE t.project_id=p.id)) AS last_activity
      FROM projects p JOIN companies c ON c.id=p.company_id
      WHERE p.status<>'archived' AND NOT EXISTS(
          SELECT 1 FROM task_transitions x JOIN tasks t ON t.id=x.task_id
          WHERE t.project_id=p.id AND x.to_state='accepted' AND x.actor_type='human')) ranked
ORDER BY last_activity DESC,id LIMIT 26
