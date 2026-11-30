SELECT json_build_object('seq',e.seq,'source',CASE WHEN e.type='SANDBOX_EXECUTED' THEN 'pre_publish' ELSE 'run_tests' END,
    'outcome',coalesce(e.payload->>'outcome',e.payload->'report'->>'outcome'),
    'exitCode',CASE WHEN e.payload->>'exitCode' ~ '^-?[0-9]{1,9}$' THEN (e.payload->>'exitCode')::int END,
    'afterLastWrite',e.seq>$3,'recordedAt',to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text
FROM run_events e WHERE e.run_id=$1::text::uuid AND e.seq<=$2
  AND ((e.type='TOOL_SUCCEEDED' AND e.payload->>'tool'='run_tests') OR
       (e.type='SANDBOX_EXECUTED' AND e.payload->>'purpose'='pre-publish verification'))
ORDER BY e.seq DESC LIMIT 1
