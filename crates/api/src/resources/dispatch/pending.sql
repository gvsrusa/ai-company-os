SELECT d.workflow_id,d.task_id::text,d.intent_id::text,d.cause::text,
       r.state AS run_state,r.outcome,r.failure_reason,r.cancel_requested_at IS NOT NULL AS cancel_requested,
       r.worker_pool_id IS NOT NULL AS pooled,p.name AS pool_name,p.status AS pool_status,
       coalesce(p.status='active' AND p.last_seen_at>now()-interval '120 seconds', false) AS online,
       to_char(p.last_seen_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS seen,
       r.execution_route,(r.limits->>'maxDurationSeconds')::integer AS duration
FROM run_dispatches d JOIN agent_runs r ON r.id=d.run_id
LEFT JOIN worker_pools p ON p.id=r.worker_pool_id
WHERE d.run_id=$1::text::uuid AND d.state='pending'
  AND ($2::text IS NULL OR d.claim_token=$2::text::uuid)
