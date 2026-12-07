SELECT json_build_object(
    'id',d.id,'companyId',d.company_id,'objectiveId',d.objective_id,'objectiveVersion',d.objective_version,
    'projectId',d.project_id,'projectName',d.project_name,'agentId',d.agent_id,'agentVersion',d.agent_version,
    'plannerName',d.planner_name,'workerPool',CASE WHEN d.worker_pool_id IS NOT NULL THEN
        json_build_object('id',d.worker_pool_id,'name',coalesce(pool.name,'')) END,
    'status',d.status,'planningRunId',d.planning_run_id,'modelRoutes',d.model_routes,'modelRoute',d.model_route,
    'limits',json_build_object('maxTotalTokens',(d.limits->>'maxTotalTokens')::numeric,
        'maxCostMicros',(d.limits->>'maxCostMicros')::numeric,'maxDurationSeconds',(d.limits->>'maxDurationSeconds')::numeric),
    'usage',json_build_object('promptTokens',coalesce((d.usage->>'promptTokens')::numeric,0),
        'completionTokens',coalesce((d.usage->>'completionTokens')::numeric,0),'costMicros',coalesce((d.usage->>'costMicros')::numeric,0)),
    'usageMeasured',d.usage_measured,'failureReason',d.failure_reason,
    'dispatchDeadline',to_char(d.dispatch_deadline AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'dispatch',CASE WHEN p.state IS NOT NULL THEN json_build_object('state',p.state,'attempts',p.attempts) END,
    'cancellation',CASE WHEN d.status='cancelled' AND d.cancelled_at IS NOT NULL AND d.cancelled_by IS NOT NULL THEN (
        SELECT json_build_object('cancelledAt',to_char(d.cancelled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'cancelledBy',d.cancelled_by,'afterCall',d.cancelled_after_call IS TRUE,'calls',count(*),
            'settledMicros',coalesce(sum(settled_micros) FILTER (WHERE state='settled'),0),
            'unresolvedMicros',coalesce(sum(reserved_micros) FILTER (WHERE state IN ('held','ambiguous')),0))
        FROM model_spend_reservations WHERE plan_draft_id=d.id
    ) END,
    'createdBy',d.created_by,'version',d.version,
    'createdAt',to_char(d.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt',to_char(d.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'generatedAt',to_char(d.generated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'appliedAt',to_char(d.applied_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'appliedBy',d.applied_by,'retryOf',d.retry_of,
    'coworkIntent',CASE WHEN d.cowork_intent IS NOT NULL THEN json_build_object('prompt',d.cowork_intent) END,
    'previewBasis',d.preview_basis,
    'replacedBy',CASE WHEN $2::text IS NULL OR d.status='failed' THEN (SELECT n.id FROM plan_drafts n WHERE n.retry_of=d.id) END
)::text AS body,
CASE WHEN $2::text IS NULL THEN (SELECT count(*) FROM plan_draft_tasks WHERE draft_id=d.id) END AS task_count
FROM plan_drafts d LEFT JOIN plan_dispatches p ON p.draft_id=d.id LEFT JOIN worker_pools pool ON pool.id=d.worker_pool_id
WHERE ($1::text IS NULL OR d.objective_id=$1::text::uuid) AND ($2::text IS NULL OR d.id=$2::text::uuid)
ORDER BY d.created_at DESC,d.id DESC LIMIT 50
