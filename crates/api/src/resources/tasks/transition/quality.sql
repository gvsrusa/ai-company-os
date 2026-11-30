WITH eligible AS (
 SELECT id,company_id,tenant_id FROM agent_runs WHERE task_id=$1::text::uuid AND company_id=$2::text::uuid
   AND state='succeeded' AND ($3::text IS NULL OR id=$3::text::uuid)
), reviewed AS (SELECT * FROM eligible WHERE (SELECT count(*) FROM eligible)=1)
INSERT INTO model_quality_stats(tenant_id,company_id,run_id,route,outcome,reviewed_by)
SELECT r.tenant_id,r.company_id,r.id,e.payload->>'route',$4,$5::text::uuid FROM reviewed r
JOIN LATERAL (SELECT payload FROM run_events WHERE run_id=r.id AND type='MODEL_COMPLETED' ORDER BY seq DESC LIMIT 1)e ON true
WHERE e.payload->>'route' ~ '^[a-z0-9-]+:[A-Za-z0-9._:/-]{1,100}$'
ON CONFLICT(tenant_id,company_id,run_id) DO NOTHING RETURNING run_id::text, route
