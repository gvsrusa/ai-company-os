WITH w AS (
      SELECT 'task_run' AS kind, a.id, a.id AS run_id, a.task_id, t.title, a.state AS status, a.created_at
        FROM agent_runs a JOIN tasks t ON t.tenant_id = a.tenant_id AND t.id = a.task_id
       WHERE a.project_id = $1::text::uuid AND a.execution_route = 'legacy'
         AND a.state IN ('queued','running')
      UNION ALL
      SELECT 'planning_run', d.id, d.planning_run_id, d.objective_id, d.objective_title, d.status, d.created_at
        FROM plan_drafts d
       WHERE d.project_id = $1::text::uuid AND d.execution_route = 'legacy' AND d.status = 'generating'
      UNION ALL
      SELECT 'pool_job', j.id, a.id, a.task_id, t.title, j.status, j.created_at
        FROM pool_jobs j
        JOIN agent_runs a ON a.tenant_id = j.tenant_id AND a.id = j.run_id
        JOIN tasks t ON t.tenant_id = a.tenant_id AND t.id = a.task_id
       WHERE a.project_id = $1::text::uuid AND j.kind = 'model_step'
  AND (j.status IN ('queued','leased')
       OR (j.status IN ('expired','cancelled') AND j.attempts > 0
           AND j.finished_at > now() - interval '10 minutes'))
  AND (a.execution_route = 'legacy'
       OR EXISTS (SELECT 1 FROM model_spend_reservations x
                   WHERE x.tenant_id = a.tenant_id AND x.agent_run_id = a.id AND x.private_pool
                     AND (x.prompt_per_1k_micros > 0 OR x.completion_per_1k_micros > 0)))
    )
    SELECT kind,id::text,run_id::text,task_id::text,coalesce(title,'') AS title,status,
           to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created,
           count(*) OVER ()::int AS total FROM w
     ORDER BY w.created_at, w.id
     LIMIT 50
