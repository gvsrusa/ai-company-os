WITH window_runs AS (
    SELECT * FROM agent_runs WHERE created_at >= $1
), by_state AS (
    SELECT state,count(*)::int AS n FROM window_runs GROUP BY state
), failures AS (
    SELECT id,task_id,failure_reason,ended_at,created_at FROM window_runs
    WHERE state='failed' ORDER BY created_at DESC LIMIT 10
), usage_by_project AS (
    SELECT r.project_id,p.name,count(*)::int AS runs,
           coalesce(sum((usage->>'steps')::int),0)::int AS steps,
           coalesce(sum((usage->>'toolCalls')::int),0)::int AS tools,
           coalesce(sum((usage->>'promptTokens')::bigint),0)::int AS prompt,
           coalesce(sum((usage->>'completionTokens')::bigint),0)::int AS completion,
           coalesce(sum((usage->>'costMicros')::bigint),0)::float8 AS cost
    FROM window_runs r JOIN projects p ON p.id=r.project_id GROUP BY r.project_id,p.name
)
SELECT json_build_object(
  'windowDays',7,'runsByState',coalesce((SELECT json_object_agg(state,n) FROM by_state),'{}'::json),
  'recentFailures',coalesce((SELECT json_agg(json_build_object('runId',id,'taskId',task_id,'reason',failure_reason,
     'endedAt',to_char(ended_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY created_at DESC) FROM failures),'[]'::json),
  'usageByProject',coalesce((SELECT json_agg(json_build_object('projectId',project_id,'projectName',name,
     'runs',runs,'steps',steps,'toolCalls',tools,'promptTokens',prompt,'completionTokens',completion,'costMicros',cost) ORDER BY name)
     FROM usage_by_project),'[]'::json),
  'pendingApprovals',$2::bigint,'integrations',json_build_object(
     'pullRequestsNeedingRefresh',(SELECT count(*) FROM pull_requests WHERE needs_refresh),
     'openPullRequestsOldestObservation',(SELECT to_char(min(observed_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM pull_requests WHERE state='open'),
     'repositoriesUnverified',(SELECT count(*) FROM repositories WHERE verification_status='unverified'),
     'repositoriesUnreachable',(SELECT count(*) FROM repositories WHERE verification_status='unreachable'),
     'webhookDeliveriesLastDay',(SELECT count(*) FROM webhook_deliveries WHERE received_at >= $3),
     'openDriftFindings',(SELECT count(*) FROM drift_findings WHERE resolved_at IS NULL))
)::text
