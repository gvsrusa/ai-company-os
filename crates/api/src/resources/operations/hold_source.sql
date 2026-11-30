SELECT x.id::text, x.created_at::text AS cursor_ts, to_char(x.month,'YYYY-MM') AS month,
       json_build_object(
         'reservationId', x.id, 'state', x.state, 'reservedMicros', x.reserved_micros, 'route', x.route,
         'createdAt', to_char(x.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
         'note', x.note, 'providerResponseId', x.provider_response_id,
         'source', CASE
            WHEN x.run_kind='task_run' AND x.agent_run_id IS NOT NULL AND r.task_id IS NOT NULL THEN
                json_build_object('kind','task_run','runId',x.agent_run_id,'taskId',r.task_id,'taskTitle',coalesce(t.title,''))
            WHEN x.run_kind='planning_run' AND x.plan_draft_id IS NOT NULL AND d.objective_id IS NOT NULL THEN
                json_build_object('kind','planning_run','draftId',x.plan_draft_id,'objectiveId',d.objective_id,'objectiveTitle',coalesce(d.objective_title,''))
         END,
         'month', to_char(x.month,'YYYY-MM')
       )::text AS item
  FROM model_spend_reservations x
  LEFT JOIN agent_runs r ON r.tenant_id=x.tenant_id AND r.id=x.agent_run_id
  LEFT JOIN tasks t ON t.tenant_id=r.tenant_id AND t.id=r.task_id
  LEFT JOIN plan_drafts d ON d.tenant_id=x.tenant_id AND d.id=x.plan_draft_id

