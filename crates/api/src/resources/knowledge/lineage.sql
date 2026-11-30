chain AS (
    SELECT k.id AS start_id,k.id AS cur_id, k.superseded_by AS next_id, 0 AS depth
    FROM knowledge_items k JOIN wanted w ON w.id=k.id WHERE k.tenant_id=$1::text::uuid
    UNION ALL
    SELECT c.start_id,k.id,k.superseded_by,c.depth+1
    FROM chain c JOIN knowledge_items k ON k.tenant_id=$1::text::uuid AND k.id=c.next_id
    WHERE c.depth<10000
),
visible AS (SELECT start_id FROM chain GROUP BY start_id HAVING bool_or(next_id IS NULL))
