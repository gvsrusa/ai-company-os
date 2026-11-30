, grouped AS (
    SELECT r.run_id,count(*) AS n,min(r.received_at) AS first_at,max(r.received_at) AS last_at,
        (extract(epoch FROM max(r.received_at))*1000000)::bigint AS last_us,
        (array_agg(r.event_seq ORDER BY r.received_at DESC,r.event_seq DESC))[1] AS last_seq,
        (array_agg(r.item_status ORDER BY r.received_at DESC,r.event_seq DESC))[1] AS item_status,
        (array_agg(r.age_days ORDER BY r.received_at DESC,r.event_seq DESC))[1] AS age_days,
        (array_agg(r.expired ORDER BY r.received_at DESC,r.event_seq DESC))[1] AS expired
    FROM knowledge_receipts r JOIN visible v ON v.start_id=r.knowledge_item_id
    WHERE r.tenant_id=$1::text::uuid AND r.knowledge_item_id=$2::text::uuid GROUP BY r.run_id
), page AS (
    SELECT g.*,a.task_id,a.agent_id,a.state,t.title AS task_title,ag.name AS agent_name
    FROM grouped g JOIN agent_runs a ON a.tenant_id=$1::text::uuid AND a.id=g.run_id
    JOIN tasks t ON t.tenant_id=a.tenant_id AND t.id=a.task_id
    JOIN agents ag ON ag.tenant_id=a.tenant_id AND ag.id=a.agent_id
    WHERE $3::text IS NULL OR (g.last_us,g.run_id)<($3::text::numeric,$4::text::uuid)
    ORDER BY g.last_us DESC,g.run_id DESC LIMIT ($5::bigint+1)
), listed AS (SELECT * FROM page ORDER BY last_us DESC,run_id DESC LIMIT $5)
SELECT json_build_object('knowledgeId',k.id,'total',(SELECT count(*) FROM grouped),
    'items',coalesce((SELECT json_agg(json_build_object(
        'runId',r.run_id,'taskId',r.task_id,'taskTitle',r.task_title,'agentId',r.agent_id,'agentName',r.agent_name,'state',r.state,'receipts',r.n,
        'firstReceivedAt',to_char(r.first_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'lastReceivedAt',to_char(r.last_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'lastEventSeq',r.last_seq,
        'atRetrieval',json_build_object('status',r.item_status,'ageDays',r.age_days,'expired',r.expired)
    ) ORDER BY r.last_us DESC,r.run_id DESC) FROM listed r),'[]'),
    'next',CASE WHEN (SELECT count(*) FROM page)>$5 THEN (SELECT last_us::text||'.'||run_id::text FROM listed ORDER BY last_us,run_id LIMIT 1) END,
    'unrecordedSearches',(SELECT count(*) FROM run_events e WHERE e.tenant_id=k.tenant_id AND e.company_id=k.company_id
        AND e.type='TOOL_SUCCEEDED' AND e.payload->>'tool'='knowledge_search' AND NOT (e.payload ? 'knowledgeReceipts'))
)::text FROM knowledge_items k WHERE k.tenant_id=$1::text::uuid AND k.id=$2::text::uuid
