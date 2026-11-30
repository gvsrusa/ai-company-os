SELECT
      (SELECT count(*)::int FROM agent_runs a
        WHERE a.project_id = $1::text::uuid AND a.execution_route = 'legacy'
          AND (a.ended_at IS NULL OR a.ended_at >= $2::text::date::timestamp AT TIME ZONE 'UTC')) AS runs,
      (SELECT count(*)::int FROM plan_drafts d
        WHERE d.project_id = $1::text::uuid AND d.status <> 'draft' AND d.execution_route = 'legacy'
          AND (d.generated_at IS NULL OR d.generated_at >= $2::text::date::timestamp AT TIME ZONE 'UTC')) AS plans,
      (SELECT count(*)::int FROM model_spend_reservations x
        WHERE x.project_id = $1::text::uuid AND x.month = $2::text::date
          AND (x.prompt_per_1k_micros > 0 OR x.completion_per_1k_micros > 0)
          AND (x.state = 'ambiguous' OR (x.state = 'held' AND x.prompt_token_bound IS NULL))) AS uncertain,
      (SELECT count(*)::int FROM pool_jobs j JOIN agent_runs a ON a.tenant_id = j.tenant_id AND a.id = j.run_id
        WHERE a.project_id = $1::text::uuid AND j.kind = 'model_step'
  AND (j.status IN ('queued','leased')
       OR (j.status IN ('expired','cancelled') AND j.attempts > 0
           AND j.finished_at > now() - interval '10 minutes'))
  AND (a.execution_route = 'legacy'
       OR EXISTS (SELECT 1 FROM model_spend_reservations x
                   WHERE x.tenant_id = a.tenant_id AND x.agent_run_id = a.id AND x.private_pool
                     AND (x.prompt_per_1k_micros > 0 OR x.completion_per_1k_micros > 0)))) AS pool
