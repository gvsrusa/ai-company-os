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
), 