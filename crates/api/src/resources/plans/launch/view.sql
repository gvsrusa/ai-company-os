SELECT json_build_object(
    'draftId',d.id,
    'tasks',coalesce((SELECT json_agg(json_build_object(
        'key',p.key,'taskId',t.id,'title',t.title,'state',t.state,'version',t.version,'repositoryId',t.repository_id,
        'waitsFor',coalesce((SELECT json_agg(json_build_object('taskId',dep.id,'title',dep.title) ORDER BY edge.created_at,dep.id)
            FROM task_dependencies edge JOIN tasks dep ON dep.id=edge.depends_on_task_id
            WHERE edge.task_id=t.id AND dep.state NOT IN ('accepted','cancelled')
              AND NOT EXISTS(SELECT 1 FROM capability_request_links cl JOIN capability_requests cr ON cr.id=cl.request_id
                WHERE cl.blocked_task_id=t.id AND cr.provider_task_id=dep.id AND cr.state IN ('published','consumer_integration','verified_closed'))),'[]'::json),
        'launch',CASE WHEN l.task_id IS NULL THEN NULL ELSE json_build_object(
            'outcome',l.outcome,'agentId',l.agent_id,'taskVersion',l.task_version,'runId',l.run_id,'intentId',l.intent_id,
            'intentState',i.state,'testRepair',coalesce(i.test_repair,r.test_repair,false),
            'publishOnlyIfGreen',coalesce(i.publish_only_if_green,r.publish_only_if_green,false),
            'repositoryChangeRequired',coalesce(i.repository_change_required,r.repository_change_required,false),
            'baselineSha',r.baseline_sha,'createdBy',l.created_by,
            'createdAt',to_char(l.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END)
        ORDER BY p.position) FROM plan_draft_tasks p JOIN tasks t ON t.id=p.created_task_id
        LEFT JOIN plan_draft_launches l ON l.task_id=t.id AND l.draft_id=d.id
        LEFT JOIN task_run_intents i ON i.id=l.intent_id LEFT JOIN agent_runs r ON r.id=l.run_id
        WHERE p.draft_id=d.id),'[]'::json)
)::text FROM plan_drafts d WHERE d.id=$1::text::uuid
