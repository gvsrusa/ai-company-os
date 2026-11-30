SELECT json_build_object(
    'id',i.id,'taskId',i.task_id,'agentId',i.agent_id,'agentName',a.name,'taskVersion',i.task_version,'expiresAt',to_char(i.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'status',CASE WHEN i.state='active' AND i.expires_at<=clock_timestamp() THEN 'expired' ELSE i.state END,
    'createdBy',i.created_by,'createdAt',to_char(i.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'consumedAt',to_char(i.consumed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'runId',i.run_id,
    'cancelledAt',to_char(i.cancelled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'cancelledBy',i.cancelled_by,'failedAt',to_char(i.failed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'failureCode',i.failure_code,'failureReason',i.failure_reason,
    'testRepair',i.test_repair IS TRUE,'publishOnlyIfGreen',i.publish_only_if_green IS TRUE,'repositoryChangeRequired',i.repository_change_required IS TRUE,
    'startFrom',CASE WHEN i.start_from_run_id IS NOT NULL THEN json_build_object('runId',i.start_from_run_id,'terminalSeq',i.start_from_terminal_seq,
    'manifestDigest',i.start_from_manifest_digest,'baseSha',i.start_from_base_sha) END
)::text FROM task_run_intents i JOIN agents a ON a.id=i.agent_id WHERE i.task_id=$1::text::uuid ORDER BY i.created_at DESC,i.id DESC LIMIT 1
