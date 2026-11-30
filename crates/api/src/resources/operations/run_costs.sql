WITH a AS (
  SELECT x.task_id, max(x.created_at) AS accepted_at
    FROM task_transitions x JOIN tasks t ON t.id = x.task_id
   WHERE x.to_state = 'accepted' AND t.state = 'accepted'
   GROUP BY x.task_id
  HAVING max(x.created_at) >= $1 AND max(x.created_at) < $2),
ra AS (
  SELECT r.id, r.task_id, r.state, r.created_at, r.execution_route,
         CASE WHEN jsonb_typeof(r.usage->'costMicros') = 'number'
              THEN (r.usage->>'costMicros')::numeric END AS summary
    FROM agent_runs r JOIN a ON a.task_id = r.task_id
   WHERE r.created_at <= a.accepted_at
     AND ($3::text[] IS NULL OR r.task_id=ANY($3::text[]::uuid[]))),
l AS (
  SELECT x.run_id, count(*)::int AS calls,
         coalesce(sum(x.settled_micros) FILTER (WHERE x.state = 'settled'), 0)::numeric AS settled,
         count(*) FILTER (WHERE x.state IN ('held','ambiguous') AND (x.prompt_per_1k_micros > 0 OR x.completion_per_1k_micros > 0))::int AS unresolved,
         coalesce(sum(x.reserved_micros) FILTER (WHERE x.state IN ('held','ambiguous') AND (x.prompt_per_1k_micros > 0 OR x.completion_per_1k_micros > 0)), 0)::numeric AS exposure,
         coalesce(bool_or(x.state IN ('held','ambiguous') AND (x.prompt_per_1k_micros > 0 OR x.completion_per_1k_micros > 0) AND x.prompt_token_bound IS NULL), false) AS unbounded,
         array_agg(DISTINCT to_char(x.month, 'YYYY-MM') ORDER BY to_char(x.month, 'YYYY-MM')) AS months
    FROM model_spend_reservations x
   WHERE x.run_kind = 'task_run' AND x.run_id IN (SELECT id FROM ra)
   GROUP BY x.run_id),
rc AS (
  SELECT ra.id, ra.task_id, ra.state, ra.created_at,
         CASE WHEN ra.execution_route = 'ledger' THEN 'ledger'
              WHEN l.calls IS NOT NULL THEN 'partial' ELSE 'run_summary' END AS source,
         CASE WHEN ra.execution_route = 'ledger' THEN coalesce(l.settled, 0)
              WHEN l.calls IS NOT NULL THEN greatest(l.settled, coalesce(ra.summary, 0))
              ELSE ra.summary END AS known,
         CASE WHEN ra.execution_route = 'ledger'
                THEN ra.state NOT IN ('queued','running') AND coalesce(l.unresolved, 0) = 0
              WHEN l.calls IS NOT NULL THEN false
              ELSE ra.summary IS NOT NULL END AS accounted,
         coalesce(l.unresolved, 0) AS unresolved,
         coalesce(l.exposure, 0) AS exposure,
         coalesce(l.unbounded, false) AS unbounded,
         coalesce(l.months, ARRAY[]::text[]) AS months
    FROM ra LEFT JOIN l ON l.run_id = ra.id)
