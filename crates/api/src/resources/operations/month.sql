WITH run_usage AS (
    SELECT project_id, count(*)::int AS runs,
      coalesce(sum((usage->>'costMicros')::numeric) FILTER (WHERE jsonb_typeof(usage->'costMicros')='number'),0)::float8 AS cost,
      count(*) FILTER (WHERE jsonb_typeof(usage->'costMicros') IS DISTINCT FROM 'number')::int AS unknown
    FROM agent_runs WHERE created_at >= $1 AND created_at < $2 GROUP BY project_id
), plan_usage AS (
    SELECT project_id, count(*)::int AS plans,
      coalesce(sum((usage->>'costMicros')::numeric) FILTER (WHERE usage_measured AND jsonb_typeof(usage->'costMicros')='number'),0)::float8 AS cost,
      count(*) FILTER (WHERE NOT usage_measured OR jsonb_typeof(usage->'costMicros') IS DISTINCT FROM 'number')::int AS unknown
    FROM plan_drafts WHERE status <> 'draft' AND created_at >= $1 AND created_at < $2 GROUP BY project_id
)
SELECT json_build_object(
 'companyId',p.company_id,'companyName',c.name,'projectId',p.id,'projectName',p.name,
 'runs',coalesce(u.runs,0),'costMicros',coalesce(u.cost,0),'runsWithoutCost',coalesce(u.unknown,0),
 'planningRuns',coalesce(pl.plans,0),'planningCostMicros',coalesce(pl.cost,0),'planningRunsWithoutCost',coalesce(pl.unknown,0),
 'totalCostMicros',coalesce(u.cost,0)+coalesce(pl.cost,0),'monthlyTargetMicros',s.monthly_target_micros,'targetVersion',coalesce(s.version,0),
 'hardLimitMicros',CASE WHEN hl.effective_month <= $3::text::date THEN hl.limit_micros END,'hardLimitVersion',coalesce(hl.version,0),
 'pendingHardLimit',CASE WHEN hl.limit_micros IS NOT NULL AND hl.effective_month > $3::text::date
    THEN json_build_object('limitMicros',hl.limit_micros,'effectiveMonth',to_char(hl.effective_month,'YYYY-MM')) END,
 'ledgerSettledMicros',coalesce(lm.settled_micros,0),'ledgerHeldMicros',coalesce(lm.held_micros,0)
)::text FROM projects p JOIN companies c ON c.id=p.company_id
LEFT JOIN run_usage u ON u.project_id=p.id LEFT JOIN plan_usage pl ON pl.project_id=p.id
LEFT JOIN project_spend_targets s ON s.project_id=p.id LEFT JOIN project_spend_limits hl ON hl.project_id=p.id
LEFT JOIN project_spend_months lm ON lm.project_id=p.id AND lm.month=$3::text::date
WHERE p.status<>'archived' OR u.runs>0 OR pl.plans>0 OR s.monthly_target_micros IS NOT NULL OR hl.limit_micros IS NOT NULL
ORDER BY c.name,p.name,p.id
