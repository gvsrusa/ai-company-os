WITH recent AS (
  SELECT id, title, requested_outcome, state, provider_application_id, consumer_application_id, created_at
  FROM capability_requests
  WHERE company_id = $1::text::uuid AND state NOT IN ('cancelled','expired')
  ORDER BY created_at DESC, id DESC LIMIT 300
), numbered AS MATERIALIZED (
  SELECT *, (row_number() OVER (ORDER BY created_at, id) - 1)::int AS idx FROM recent
), edges AS (
  SELECT a.idx, array_agg(b.idx) AS neighbors, min(s.score)::text::double precision AS minimum
  FROM numbered a JOIN numbered b ON a.idx < b.idx
  CROSS JOIN LATERAL (SELECT extensions.similarity(a.requested_outcome,b.requested_outcome) AS score) s
  WHERE s.score >= $2 GROUP BY a.idx
)
SELECT n.id::text, n.title, n.requested_outcome, n.state, n.provider_application_id::text,
       n.consumer_application_id::text, coalesce(e.neighbors,'{}') AS neighbors, e.minimum
FROM numbered n LEFT JOIN edges e USING (idx) ORDER BY n.idx
