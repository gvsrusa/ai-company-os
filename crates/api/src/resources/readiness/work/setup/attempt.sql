SELECT json_build_object('id',r.id,'taskId',t.id,'taskTitle',t.title,'taskState',t.state,
    'taskRepositoryId',t.repository_id,'agentName',a.name,'agentId',a.id,'state',r.state,
    'reason',r.failure_reason,'createdAt',to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'endedAt',to_char(r.ended_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text
FROM agent_runs r JOIN tasks t ON t.id=r.task_id JOIN agents a ON a.id=r.agent_id
WHERE r.project_id=$1::text::uuid AND 'workspace_write'=ANY(r.effective_tools)
