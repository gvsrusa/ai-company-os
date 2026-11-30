SELECT json_build_object('id',r.id,'taskId',t.id,'taskTitle',t.title,'agentId',a.id,'agentName',a.name,'state',r.state,
    'outcome',r.outcome,'usage',r.usage,'failureReason',r.failure_reason,
    'createdAt',to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'endedAt',to_char(r.ended_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text
FROM agent_runs r JOIN tasks t ON r.task_id=t.id JOIN agents a ON r.agent_id=a.id WHERE r.project_id=$1::text::uuid
ORDER BY r.created_at DESC,r.id DESC LIMIT 20
