WITH ev AS (
  SELECT e.seq, e.created_at, e.type, e.payload,
         (row_number() OVER (ORDER BY e.seq))::int AS position
    FROM run_events e
   WHERE e.tenant_id = $1::text::uuid AND e.run_id = $2::text::uuid
)
SELECT ev.seq, ev.position, to_char(ev.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created, ev.type,
       ev.payload->>'tool' AS tool, ev.payload->>'path' AS path, ev.payload->>'purpose' AS purpose,
       ev.payload->>'sha256' AS sha256, ev.payload->>'bytes' AS ev_bytes,
       ev.payload->>'previous' AS previous,
       ev.payload->>'revision' AS revision, ev.payload->>'baseSha' AS base_sha,
       ev.payload->'report'->>'outcome' AS outcome,
       ev.payload->>'number' AS pr_number, ev.payload->>'url' AS pr_url,
       a.id::text AS art_id, a.sha256 AS art_sha,
       CASE WHEN a.id IS NULL THEN NULL ELSE 'sha256:' || encode(sha256(a.bytes), 'hex') END AS computed,
       octet_length(a.bytes) AS size
  FROM ev
  LEFT JOIN artifacts a
    ON ev.type = 'TOOL_SUCCEEDED'
   AND a.id = CASE WHEN ev.payload->>'artifactId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
   THEN (ev.payload->>'artifactId')::uuid END
   AND a.tenant_id = $1::text::uuid
   AND a.run_id = $2::text::uuid
 WHERE ev.seq <= $3
   AND ((ev.type = 'TOOL_SUCCEEDED' AND ev.payload->>'tool' IN ('workspace_write', 'workspace_edit', 'workspace_delete'))
     OR (ev.type = 'SANDBOX_EXECUTED' AND ev.payload->>'purpose' = 'pre-publish verification')
     OR ev.type IN ('PR_OPENED', 'WORKSPACE_PREPARED')
     OR ev.position % $4 = 0)
 ORDER BY ev.seq
