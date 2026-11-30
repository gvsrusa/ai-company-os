WITH calls AS (
  SELECT route, count(*)::float8 AS samples, avg(ok::int)::float8 AS success,
    (percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE ok))::float8 AS latency,
    avg(cost_micros)::float8 AS cost
  FROM (
    SELECT route,ok,latency_ms,cost_micros,row_number() OVER (PARTITION BY route ORDER BY created_at DESC,id) AS ordinal
    FROM model_call_stats WHERE company_id=$1::text::uuid AND route=ANY($2)
  ) latest WHERE ordinal<=50 GROUP BY route
), reviews AS (
  SELECT route,count(*)::float8 AS reviews,avg((outcome='accepted')::int)::float8 AS acceptance
  FROM (
    SELECT route,outcome,row_number() OVER (PARTITION BY route ORDER BY created_at DESC,id) AS ordinal
    FROM model_quality_stats WHERE company_id=$1::text::uuid AND route=ANY($2)
  ) latest WHERE ordinal<=50 GROUP BY route
)
SELECT c.*,r.reviews,r.acceptance FROM calls c LEFT JOIN reviews r USING(route)
