WITH RECURSIVE up AS (
  SELECT id, 0 AS depth FROM knowledge_items
  WHERE tenant_id=auth.current_tenant_id() AND id=ANY($1::text[]::uuid[])
  UNION
  SELECT p.id, up.depth+1 FROM knowledge_items p JOIN up ON p.superseded_by=up.id
  WHERE p.tenant_id=auth.current_tenant_id() AND up.depth<10000
), affected AS (SELECT DISTINCT id FROM up LIMIT 1000),
cand AS (
  SELECT k.id, k.company_id, k.title, k.status, k.superseded_by, k.invalidated_at
    FROM knowledge_items k
   WHERE k.tenant_id = auth.current_tenant_id() AND k.status IN ('superseded', 'invalidated')
     AND k.id IN (SELECT id FROM affected)
     AND EXISTS (SELECT 1 FROM knowledge_receipts r
                  WHERE r.tenant_id = k.tenant_id AND r.knowledge_item_id = k.id)
),
walk AS (
  SELECT c.id AS start_id, c.superseded_by AS cur_id, 1 AS depth
    FROM cand c WHERE c.status = 'superseded'
  UNION ALL
  SELECT w.start_id, k.superseded_by, w.depth + 1
    FROM walk w
    JOIN knowledge_items k ON k.tenant_id = auth.current_tenant_id() AND k.id = w.cur_id
   WHERE k.superseded_by IS NOT NULL AND w.depth < 10000
),
lineage AS (
  SELECT w.start_id,
         bool_and(k.id IS NOT NULL) AS all_visible,
         (array_agg(k.id ORDER BY w.depth))[1] AS successor_id,
         (array_agg(k.created_at ORDER BY w.depth))[1] AS successor_at,
         (array_agg(k.id ORDER BY w.depth DESC))[1] AS head_id,
         (array_agg(k.status ORDER BY w.depth DESC))[1] AS head_status,
         (array_agg(k.created_at ORDER BY w.depth DESC))[1] AS head_at,
         (array_agg(k.invalidated_at ORDER BY w.depth DESC))[1] AS head_invalidated_at
    FROM walk w
    LEFT JOIN knowledge_items k ON k.tenant_id = auth.current_tenant_id() AND k.id = w.cur_id
   GROUP BY w.start_id
),
keyed AS (
  SELECT c.id, c.company_id, c.title,
         CASE WHEN c.status = 'invalidated' THEN 'invalidated' ELSE 'superseded' END AS kind,
         CASE WHEN c.status = 'invalidated' THEN NULL ELSE l.head_id END AS head_id,
         c.status = 'superseded' AND l.head_status = 'invalidated' AS head_invalidated,
         CASE WHEN c.status = 'invalidated' THEN c.invalidated_at ELSE l.successor_at END
           AS corrected_at,
         CASE WHEN c.status = 'invalidated' THEN c.invalidated_at
              WHEN l.head_status = 'invalidated' THEN coalesce(l.head_invalidated_at, l.head_at)
              ELSE l.head_at END AS since
    FROM cand c
    LEFT JOIN lineage l ON l.start_id = c.id
   WHERE (c.status = 'invalidated' AND c.invalidated_at IS NOT NULL)
      OR (c.status = 'superseded' AND l.all_visible AND l.successor_id IS NOT NULL
          AND l.head_status <> 'superseded')
),
waiting AS (
  SELECT DISTINCT kk.id AS knowledge_id, a.transition_id, ta.project_id, a.reviewer_id
    FROM keyed kk
    JOIN knowledge_receipts r ON r.tenant_id = auth.current_tenant_id() AND r.knowledge_item_id = kk.id
    JOIN agent_runs ar ON ar.tenant_id = r.tenant_id AND ar.id = r.run_id
    JOIN task_acceptance_receipts a
      ON a.tenant_id = r.tenant_id AND a.task_id = ar.task_id AND a.reviewed_run_id = r.run_id
    JOIN tasks ta ON ta.tenant_id = a.tenant_id AND ta.id = a.task_id
   WHERE a.created_at < kk.corrected_at
     AND NOT EXISTS (
       SELECT 1 FROM knowledge_acceptance_reviews rv
        WHERE rv.tenant_id = auth.current_tenant_id() AND rv.knowledge_item_id = kk.id
          AND rv.transition_id = a.transition_id
          AND coalesce(rv.head_id, rv.knowledge_item_id) = coalesce(kk.head_id, kk.id)
          AND rv.head_invalidated = kk.head_invalidated)
)
SELECT kk.id::text,kk.company_id::text,kk.head_id::text,kk.head_invalidated,
       array_agg(DISTINCT w.reviewer_id::text)
  FROM keyed kk JOIN waiting w ON w.knowledge_id=kk.id
 GROUP BY kk.id,kk.company_id,kk.head_id,kk.head_invalidated
