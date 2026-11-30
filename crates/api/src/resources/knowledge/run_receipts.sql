, receipts AS (
    SELECT r.* FROM knowledge_receipts r JOIN visible v ON v.start_id=r.knowledge_item_id
    WHERE r.tenant_id=$1::text::uuid AND r.run_id=$2::text::uuid
), counts AS (
    SELECT event_seq,count(*) AS n FROM receipts GROUP BY event_seq
), calls AS (SELECT * FROM places WHERE is_search ORDER BY seq LIMIT 201
), page AS (
    SELECT r.*,k.kind,k.title,k.classification,k.status,k.superseded_by
    FROM receipts r JOIN knowledge_items k ON k.tenant_id=r.tenant_id AND k.id=r.knowledge_item_id
    WHERE (r.event_seq,r.position)>($3::int,$4::int)
    ORDER BY r.event_seq,r.position LIMIT ($5::bigint+1)
), listed AS (SELECT * FROM page ORDER BY event_seq,position LIMIT $5)
SELECT json_build_object(
    'runId',a.id,'companyId',a.company_id,
    'calls', coalesce((SELECT json_agg(json_build_object('eventSeq',c.seq,'place',c.place,
        'at',to_char(c.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'recorded',c.recorded,'received',CASE WHEN c.recorded THEN coalesce(n.n,0) END) ORDER BY c.seq)
        FROM (SELECT * FROM calls ORDER BY seq LIMIT 200) c LEFT JOIN counts n ON n.event_seq=c.seq),'[]'),
    'callsTruncated',(SELECT count(*)>200 FROM calls),'total',(SELECT count(*) FROM receipts),
    'items',coalesce((SELECT json_agg(json_build_object('eventSeq',l.event_seq,'position',l.position,
        'receivedAt',to_char(l.received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'atRetrieval',json_build_object('status',l.item_status,'ageDays',l.age_days,'expired',l.expired),
        'item',json_build_object('id',l.knowledge_item_id,'kind',l.kind,'title',l.title,'classification',l.classification,'status',l.status,'supersededBy',l.superseded_by))
        ORDER BY l.event_seq,l.position) FROM listed l),'[]'),
    'next',CASE WHEN (SELECT count(*) FROM page)>$5 THEN (SELECT event_seq::text||'.'||position::text FROM listed ORDER BY event_seq DESC,position DESC LIMIT 1) END
)::text FROM agent_runs a WHERE a.tenant_id=$1::text::uuid AND a.id=$2::text::uuid
