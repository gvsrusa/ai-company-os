SELECT runner_image, status IN ('queued','running') AND deadline_at<=now() AS overdue,
json_build_object(
'id',id,'taskId',task_id,'agentId',agent_id,'repositoryId',repository_id,
'repositoryName',owner_name||'/'||repo_name,'defaultBranch',default_branch,
'commitSha',commit_sha,'profile',test_profile,'execution',execution,
'workerPoolId',worker_pool_id,'status',status,'report',report,'logSha256',log_sha256,
'log',log,'logTruncated',false,'failureReason',failure_reason,'requestedBy',requested_by,
'createdAt',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
'deadlineAt',to_char(deadline_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
'startedAt',to_char(started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
'finishedAt',to_char(finished_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)::text AS body FROM repository_baseline_checks
