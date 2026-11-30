SELECT jsonb_build_object(
    'id',r.id,'taskId',r.task_id,'taskTitle',t.title,'projectId',r.project_id,'agentId',r.agent_id,'agentName',a.name,
    'agentVersion',r.agent_version,'instructionsDigest',r.instructions_digest,'instructionsPinned',r.instructions_snapshot IS NOT NULL,
    'testRepair',r.test_repair IS TRUE,'publishOnlyIfGreen',r.publish_only_if_green IS TRUE,'repositoryChangeRequired',r.repository_change_required IS TRUE,
    'baselineCheckId',r.baseline_check_id,'baselineSha',r.baseline_sha,'modelProvider',r.model_provider,'modelId',r.model_id,
    'adapterId',r.adapter_id,'adapterVersion',r.adapter_version,'modelRoutes',r.model_routes,'routing',r.routing,
    'authzCtx',jsonb_build_object('policyVersion',r.authz_ctx->'policyVersion','tools',coalesce(nullif(r.authz_ctx->'tools','null'),to_jsonb(r.effective_tools)),
    'connectionIds',coalesce(nullif(r.authz_ctx->'connectionIds','null'),'[]'), 'grantIds',coalesce(nullif(r.authz_ctx->'grantIds','null'),'[]')),
    'workerPoolId',r.worker_pool_id,'state',r.state,'outcome',r.outcome,'effectiveTools',r.effective_tools,
    'limits',r.limits || jsonb_build_object('maxCostMicros',r.limits->'maxCostMicros'),
    'usage',r.usage || jsonb_build_object('costMicros',coalesce(nullif(r.usage->'costMicros','null'),'0')),
    'output',r.output,'failureReason',r.failure_reason,'initiatedBy',r.initiated_by,'correlationId',r.correlation_id,
    'cancelRequestedAt',to_char(r.cancel_requested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'cancelRequestedBy',r.cancel_requested_by,'cancelDelivery',rc.state,
    'deadlineAt',to_char(r.deadline_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'feedbackTransitionId',r.feedback_transition_id,'createdAt',to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'startedAt',to_char(r.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'endedAt',to_char(r.ended_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text FROM agent_runs r JOIN agents a ON a.id=r.agent_id JOIN tasks t ON t.id=r.task_id LEFT JOIN run_cancellations rc ON rc.run_id=r.id
