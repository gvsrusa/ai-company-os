, reviewed AS (
    SELECT rv.* FROM knowledge_acceptance_reviews rv JOIN corrections c ON c.id=rv.knowledge_item_id
    WHERE rv.tenant_id=$1::text::uuid AND coalesce(rv.head_id,rv.knowledge_item_id)=c.head_id
      AND rv.head_invalidated=(c.status='superseded' AND c.head_status='invalidated')
), groups AS (
    SELECT a.transition_id,a.task_id,a.reviewed_run_id AS run_id,a.created_at AS accepted_at,a.task_version,a.task_title,
        (extract(epoch FROM a.created_at)*1000000)::bigint AS acc_us,
        count(*) AS n,min(r.received_at) AS first_at,max(r.received_at) AS last_at,
        (array_agg(r.event_seq ORDER BY r.received_at DESC,r.event_seq DESC))[1] AS last_seq
    FROM knowledge_receipts r JOIN corrections c ON c.id=r.knowledge_item_id
    JOIN agent_runs ar ON ar.tenant_id=r.tenant_id AND ar.id=r.run_id
    JOIN task_acceptance_receipts a ON a.tenant_id=ar.tenant_id AND a.task_id=ar.task_id AND a.reviewed_run_id=ar.id
    WHERE r.tenant_id=$1::text::uuid
      AND a.created_at<date_trunc('milliseconds',coalesce(c.successor_at,c.invalidated_at))
      AND ($6::text IS NULL OR EXISTS(SELECT 1 FROM tasks t WHERE t.id=a.task_id AND t.tenant_id=a.tenant_id AND t.project_id=$6::text::uuid))
      AND (NOT $7 OR NOT EXISTS(SELECT 1 FROM reviewed rv WHERE rv.transition_id=a.transition_id))
    GROUP BY a.transition_id,a.task_id,a.reviewed_run_id,a.created_at,a.task_version,a.task_title
), page AS (
    SELECT g.*,ta.title,ta.state AS task_state,ar.state AS run_state,ag.name AS agent_name
    FROM groups g JOIN agent_runs ar ON ar.tenant_id=$1::text::uuid AND ar.id=g.run_id
    JOIN tasks ta ON ta.tenant_id=ar.tenant_id AND ta.id=g.task_id
    JOIN agents ag ON ag.tenant_id=ar.tenant_id AND ag.id=ar.agent_id
    WHERE $3::text IS NULL OR (g.acc_us,g.transition_id)<($3::text::numeric,$4::text::uuid)
    ORDER BY g.acc_us DESC,g.transition_id DESC LIMIT ($5::bigint+1)
), listed AS (SELECT * FROM page ORDER BY acc_us DESC,transition_id DESC LIMIT $5),
rows AS (
    SELECT l.*,pos.position,CASE WHEN pos.position<=500 THEN -1 ELSE coalesce(pa.seq,-1) END AS boundary,
        CASE WHEN rv.id IS NOT NULL THEN json_build_object('id',rv.id,'transitionId',l.transition_id,'outcome',rv.outcome,'reason',rv.reason,
            'followUp',CASE WHEN ft.id IS NOT NULL THEN json_build_object('taskId',ft.id,'title',ft.title,'state',ft.state) END,
            'decidedBy',rv.created_by,'decidedAt',to_char(rv.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) END AS review
    FROM listed l CROSS JOIN LATERAL (
        SELECT count(*)::int AS position FROM run_events WHERE tenant_id=$1::text::uuid AND run_id=l.run_id AND seq<=l.last_seq
    ) pos LEFT JOIN LATERAL (
        SELECT seq FROM run_events WHERE tenant_id=$1::text::uuid AND run_id=l.run_id ORDER BY seq OFFSET greatest(((pos.position-1)/500)*500-1,0) LIMIT 1
    ) pa ON true
    LEFT JOIN LATERAL (SELECT * FROM reviewed WHERE transition_id=l.transition_id ORDER BY created_at LIMIT 1) rv ON true
    LEFT JOIN tasks ft ON ft.tenant_id=rv.tenant_id AND ft.id=rv.follow_up_task_id
), detail AS (
    SELECT c.*,CASE WHEN c.status='superseded' THEN json_build_object('kind','superseded','at',to_char(c.successor_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'successor',json_build_object('id',c.superseded_by,'title',c.successor_title,'status',c.successor_status,'createdAt',to_char(c.successor_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
        'current',json_build_object('id',c.head_id,'title',c.head_title,'status',c.head_status,'createdAt',to_char(c.head_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
        ELSE json_build_object('kind','invalidated','at',to_char(c.invalidated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'reason',c.invalidation_reason) END AS dto FROM corrections c
)
SELECT CASE WHEN coalesce(c.successor_at,c.invalidated_at) IS NULL THEN
    json_build_object('knowledgeId',k.id,'status',k.status,'total',0,'items','[]'::json,'next',null,'correction',c.dto)
ELSE json_build_object('knowledgeId',k.id,'status',k.status,'correction',c.dto,'total',(SELECT count(*) FROM groups),
    'items',coalesce((SELECT json_agg(json_build_object('relationship','received_by_reviewed_run',
        'acceptance',json_build_object('transitionId',r.transition_id,'acceptedAt',to_char(r.accepted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'taskVersion',r.task_version,'taskTitle',r.task_title),
        'task',json_build_object('id',r.task_id,'title',r.title,'state',r.task_state),
        'run',json_build_object('id',r.run_id,'agentName',r.agent_name,'state',r.run_state),'receipts',r.n,
        'firstReceivedAt',to_char(r.first_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'lastReceivedAt',to_char(r.last_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'lastRetrieval',json_build_object('eventSeq',r.last_seq,'place',json_build_object('seq',r.last_seq,'position',r.position,'pageAfter',r.boundary)),'review',r.review
    ) ORDER BY r.acc_us DESC,r.transition_id DESC) FROM rows r),'[]'),
    'next',CASE WHEN (SELECT count(*) FROM page)>$5 THEN (SELECT acc_us::text||'.'||transition_id::text FROM listed ORDER BY acc_us,transition_id LIMIT 1) END)
END::text FROM knowledge_items k LEFT JOIN detail c ON c.id=k.id WHERE k.tenant_id=$1::text::uuid AND k.id=$2::text::uuid
