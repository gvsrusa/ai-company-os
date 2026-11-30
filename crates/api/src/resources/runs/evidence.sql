WITH chosen AS (
    (SELECT seq FROM run_events WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid
      AND type='SANDBOX_EXECUTED' AND payload->>'purpose'='pre-publish verification' ORDER BY seq LIMIT 20)
    UNION ALL
    (SELECT seq FROM run_events WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid
      AND type='PUBLICATION_CONFLICT' ORDER BY seq LIMIT 1)
    UNION ALL
    (SELECT seq FROM run_events WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid
      AND type='PUBLICATION_WITHHELD' ORDER BY seq LIMIT 1)
    UNION ALL
    (SELECT seq FROM run_events WHERE tenant_id=$1::text::uuid AND run_id=$2::text::uuid
      AND type IN ('RUN_COMPLETED','RUN_FAILED','RUN_CANCELLED','BUDGET_EXHAUSTED') ORDER BY seq DESC LIMIT 1)
)
SELECT e.seq,e.type,e.payload::text,
       to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created
  FROM chosen JOIN run_events e ON e.tenant_id=$1::text::uuid AND e.run_id=$2::text::uuid AND e.seq=chosen.seq
 ORDER BY e.seq
