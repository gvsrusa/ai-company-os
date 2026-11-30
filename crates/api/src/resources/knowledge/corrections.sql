, corrections AS (
    SELECT k.id,k.company_id,k.kind,k.title,k.classification,k.status,k.superseded_by,k.invalidation_reason,k.invalidated_at,
        h.id AS head_id,h.title AS head_title,h.status AS head_status,h.created_at AS head_at,
        s.title AS successor_title,s.status AS successor_status,s.created_at AS successor_at
    FROM chain c JOIN knowledge_items h ON h.tenant_id=$1::text::uuid AND h.id=c.cur_id
    JOIN knowledge_items k ON k.tenant_id=h.tenant_id AND k.id=c.start_id
    LEFT JOIN knowledge_items s ON s.tenant_id=k.tenant_id AND s.id=k.superseded_by
    WHERE c.next_id IS NULL AND k.status IN ('invalidated','superseded')
)
