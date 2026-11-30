SELECT p.company_id::text,
  (SELECT COALESCE(json_agg(a ORDER BY a.created_at,a.id),'[]') FROM
    (SELECT id,name,created_at FROM applications WHERE owning_project_id=p.id) a)::text AS apps,
  (SELECT COALESCE(json_agg(json_build_object(
      'id',r.id,'name',r.owner_name||'/'||r.repo_name,'application',r.application_id,
      'provider',r.provider,'status',r.verification_status,
      'observed',to_char(r.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'connection',c.id,'conn_provider',c.provider,'conn_status',c.status,'display',c.display_name,'login',c.account_login,
      'verified_at',to_char(c.last_verified_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'error',c.last_error
  ) ORDER BY r.created_at,r.id),'[]') FROM repositories r
    JOIN applications a ON a.id=r.application_id LEFT JOIN connections c ON c.id=r.connection_id
    WHERE a.owning_project_id=p.id)::text AS repos,
  choice.task_id::text AS choice,choice.version AS choice_version,
  (SELECT json_build_object('id',r.id,'taskId',r.task_id,
      'endedAt',to_char(COALESCE(r.ended_at,r.created_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text
   FROM agent_runs r WHERE r.project_id=p.id AND r.state='succeeded' AND 'workspace_write'=ANY(r.effective_tools)
   ORDER BY r.ended_at,r.id LIMIT 1) AS first_success
FROM projects p LEFT JOIN project_next_tasks choice ON choice.project_id=p.id
WHERE p.id=$1::text::uuid
