WITH tasks_here AS (
 SELECT * FROM tasks WHERE project_id=$1::text::uuid AND state NOT IN ('accepted','cancelled')
), requests AS (
 SELECT l.blocked_task_id AS waiting,l.created_at AS since,r.*,pp.name AS provider_name,rp.name AS requester_name
 FROM capability_request_links l JOIN tasks_here w ON w.id=l.blocked_task_id JOIN capability_requests r ON r.id=l.request_id
 JOIN projects pp ON pp.id=r.provider_project_id JOIN projects rp ON rp.id=r.requester_project_id
 WHERE r.state NOT IN ('verified_closed','rejected','cancelled','expired')
), reasons AS (
 SELECT w.id AS waiting,1 AS tier,d.created_at AS since,json_build_object('kind','dependency',
    'task',json_build_object('id',u.id,'title',u.title,'state',u.state,'projectId',u.project_id),
    'nextAction',CASE u.state WHEN 'in_review' THEN format('Review and accept "%s".',u.title)
        WHEN 'failed' THEN format('Retry or rework "%s", which failed.',u.title)
        ELSE format('Finish "%s" (%s).',u.title,replace(u.state,'_',' ')) END,
    'owner',CASE WHEN u.state='in_review' AND u.reviewer_user_id IS NOT NULL THEN json_build_object('type','user','userId',u.reviewer_user_id)
         ELSE json_build_object('type','project','projectId',up.id,'projectName',up.name) END) AS body
 FROM tasks_here w JOIN task_dependencies d ON d.task_id=w.id JOIN tasks u ON u.id=d.depends_on_task_id JOIN projects up ON up.id=u.project_id
 WHERE u.state NOT IN ('accepted','cancelled') AND NOT EXISTS(SELECT 1 FROM requests r WHERE r.waiting=w.id AND r.provider_task_id=u.id)
 UNION ALL
 SELECT waiting,2,since,json_build_object('kind','capability_request','request',json_build_object('id',id,'title',title,'state',state),
    'nextAction',CASE WHEN state IN ('published','consumer_integration') THEN 'Verify the delivered capability.'
        WHEN state='needs_clarification' THEN 'The person who asked answers the provider team’s question.'
        WHEN state='draft' THEN 'Submit the request.' ELSE format('The provider team decides and delivers (%s).',replace(state,'_',' ')) END,
    'owner',CASE WHEN state='needs_clarification' THEN json_build_object('type','user','userId',requested_by)
        WHEN state IN ('draft','published','consumer_integration') THEN json_build_object('type','project','projectId',requester_project_id,'projectName',requester_name)
        ELSE json_build_object('type','project','projectId',provider_project_id,'projectName',provider_name) END)
 FROM requests
 UNION ALL
 SELECT w.id,3,w.updated_at,json_build_object('kind','failed_run',
    'run',CASE WHEN r.id IS NOT NULL THEN json_build_object('id',r.id,'outcome',r.outcome,'failureReason',r.failure_reason,
        'endedAt',to_char(r.ended_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END,
    'nextAction','Retry the task (move it to ready) or cancel it.','owner',json_build_object('type','user','userId',coalesce(r.initiated_by,w.created_by)))
 FROM tasks_here w LEFT JOIN LATERAL (
    SELECT id,outcome,failure_reason,ended_at,initiated_by FROM agent_runs
    WHERE task_id=w.id AND project_id=w.project_id ORDER BY created_at DESC LIMIT 1
 ) r ON true WHERE w.state='failed'
), all_reasons AS (
 SELECT * FROM reasons UNION ALL
 SELECT w.id,4,x.created_at,json_build_object('kind','manual','reason',x.reason,
    'since',to_char(x.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'nextAction','Resolve the blocker and move the task back to ready.',
    'owner',json_build_object('type','user','userId',CASE WHEN x.actor_type='human' THEN x.actor_id ELSE w.created_by END))
 FROM tasks_here w JOIN LATERAL (
    SELECT reason,created_at,actor_type,actor_id FROM task_transitions
    WHERE task_id=w.id AND to_state='blocked' ORDER BY created_at DESC LIMIT 1
 ) x ON true WHERE w.state='blocked' AND NOT EXISTS(SELECT 1 FROM reasons r WHERE r.waiting=w.id)
)
SELECT json_build_object('task',json_build_object('id',w.id,'title',w.title,'state',w.state),'reasons',json_agg(r.body ORDER BY r.tier,r.since))::text
FROM tasks_here w JOIN all_reasons r ON r.waiting=w.id GROUP BY w.id,w.title,w.state,w.created_at ORDER BY w.created_at,w.id
