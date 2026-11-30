, events AS (
    SELECT seq, created_at, row_number() OVER (ORDER BY seq)::int AS position,
        type='TOOL_SUCCEEDED' AND payload->>'tool'='knowledge_search' AS is_search,
        payload ? 'knowledgeReceipts' AS recorded
    FROM run_events WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid
), places AS (
    SELECT e.*,json_build_object('seq',e.seq,'position',e.position,'pageAfter',coalesce(b.seq,-1)) AS place
    FROM events e LEFT JOIN events b ON b.position=((e.position-1)/500)*500
)
