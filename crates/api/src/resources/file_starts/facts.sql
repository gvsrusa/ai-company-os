SELECT r.task_id::text,t.repository_id::text AS task_repo,r.state,
       CASE WHEN jsonb_typeof(r.test_profile->'repositoryId')='string' THEN r.test_profile->>'repositoryId' END AS source_repo,
       terminal.seq,terminal.kind,terminal.recorded_at,
       EXISTS(SELECT 1 FROM pull_requests p WHERE p.run_id=r.id)
         OR EXISTS(SELECT 1 FROM run_events e WHERE e.run_id=r.id AND e.type='PR_OPENED') AS published,
       EXISTS(SELECT 1 FROM run_effect_authorizations a WHERE a.run_id=r.id AND a.kind='publication'
           AND (NOT EXISTS(SELECT 1 FROM run_events w WHERE w.run_id=r.id AND w.type='PUBLICATION_WITHHELD')
             OR NOT EXISTS(SELECT 1 FROM run_events e WHERE e.run_id=r.id AND e.seq=a.seq+1
                           AND e.type IN ('PUBLICATION_WITHHELD','TEST_REPAIR_REQUESTED')))) AS unsettled,
       CASE WHEN jsonb_typeof(p.payload->'baseSha')='string' AND p.payload->>'baseSha' ~ '^[0-9a-f]{40}$' THEN p.payload->>'baseSha' END AS base,
       coalesce(p.payload->'continuation' NOT IN ('null'::jsonb,'false'::jsonb,'""'::jsonb,'0'::jsonb),false) AS continuation
FROM agent_runs r JOIN tasks t ON t.id=r.task_id
LEFT JOIN LATERAL (
    SELECT seq,type AS kind,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS recorded_at
    FROM run_events WHERE run_id=r.id AND type IN ('RUN_COMPLETED','RUN_FAILED','RUN_CANCELLED','BUDGET_EXHAUSTED')
    ORDER BY seq DESC LIMIT 1
) terminal ON true
LEFT JOIN LATERAL (
    SELECT payload FROM run_events WHERE run_id=r.id AND type='WORKSPACE_PREPARED' AND seq<=terminal.seq
    ORDER BY seq LIMIT 1
) p ON true
WHERE r.id=$1::text::uuid
