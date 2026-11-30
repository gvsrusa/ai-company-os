, history AS (
    SELECT r.*,row_number() OVER (PARTITION BY r.knowledge_item_id ORDER BY r.event_seq,r.position) AS entry,
        row_number() OVER (PARTITION BY r.knowledge_item_id ORDER BY r.received_at DESC,r.event_seq DESC) AS recent
    FROM knowledge_receipts r JOIN corrections c ON c.id=r.knowledge_item_id
    WHERE r.tenant_id=$1::text::uuid AND r.run_id=$2::text::uuid
), totals AS (
    SELECT knowledge_item_id,count(*) AS n,min(received_at) AS first_at,max(received_at) AS last_at
    FROM history GROUP BY knowledge_item_id ORDER BY last_at DESC,knowledge_item_id LIMIT 50
), retrievals AS (
    SELECT r.knowledge_item_id,json_agg(json_build_object('eventSeq',r.event_seq,'position',r.position,
        'receivedAt',to_char(r.received_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'place',p.place)
        ORDER BY r.event_seq,r.position) AS entries,count(*) AS n
    FROM history r JOIN totals t USING (knowledge_item_id) JOIN places p ON p.seq=r.event_seq
    WHERE r.entry<=20 GROUP BY r.knowledge_item_id
), identities AS (
    SELECT id::text||CASE WHEN status='invalidated' THEN ':invalidated'
        ELSE ':superseded:'||head_id::text||':'||CASE WHEN head_status='invalidated' THEN '1' ELSE '0' END END AS identity FROM corrections
), keys AS (
    SELECT DISTINCT left(encode(sha256(convert_to('aicos.run-knowledge-correction.v1:'||identity,'UTF8')),'hex'),16) AS key FROM identities
), descriptions AS (
    SELECT c.*, t.first_at,t.last_at,t.n,h.item_status,h.age_days,h.expired,coalesce(r.entries,'[]') AS entries,coalesce(r.n,0) AS retrieved,
        to_char(c.successor_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS successor_iso,
        to_char(c.head_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS head_iso
    FROM totals t JOIN corrections c ON c.id=t.knowledge_item_id JOIN history h ON h.knowledge_item_id=c.id AND h.recent=1
    LEFT JOIN retrievals r ON r.knowledge_item_id=c.id
), searches AS (SELECT * FROM places WHERE is_search)
SELECT json_build_object('runId',a.id,'taskId',a.task_id,'companyId',a.company_id,'total',(SELECT count(*) FROM corrections),
    'correctionKeys',ARRAY(SELECT key FROM keys ORDER BY key COLLATE "C"),
    'items',coalesce((SELECT json_agg(json_build_object(
        'version',json_build_object('id',d.id,'kind',d.kind,'title',d.title,'classification',d.classification,'status',d.status),
        'correction',CASE WHEN d.status='superseded' THEN json_build_object('kind','superseded','at',d.successor_iso,
            'successor',json_build_object('id',d.superseded_by,'title',d.successor_title,'status',d.successor_status,'createdAt',d.successor_iso),
            'current',json_build_object('id',d.head_id,'title',d.head_title,'status',d.head_status,'createdAt',d.head_iso))
          ELSE json_build_object('kind','invalidated','at',to_char(d.invalidated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),'reason',d.invalidation_reason) END,
        'receipts',d.n,'firstReceivedAt',to_char(d.first_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'lastReceivedAt',to_char(d.last_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'atRetrieval',json_build_object('status',d.item_status,'ageDays',d.age_days,'expired',d.expired),
        'retrievals',d.entries,'retrievalsTruncated',d.n>d.retrieved) ORDER BY d.last_at DESC,d.id) FROM descriptions d),'[]'),
    'searches',(SELECT count(*) FROM searches),'unrecordedSearches',(SELECT count(*) FROM searches WHERE NOT recorded),
    'unrecorded',ARRAY(SELECT place FROM searches WHERE NOT recorded ORDER BY seq LIMIT 20)
)::text FROM agent_runs a WHERE a.tenant_id=$1::text::uuid AND a.id=$2::text::uuid
