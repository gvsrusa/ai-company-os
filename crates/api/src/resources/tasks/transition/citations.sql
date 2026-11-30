SELECT e.id::text,e.evidence_type,e.origin,e.artifact_uri,e.summary::text AS summary,e.content_sha256,
       to_char(e.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS observed
FROM evidence_records e
WHERE e.id=ANY($2::text[]::uuid[]) AND (
    (e.subject_type='task' AND e.subject_id=$1::text::uuid)
 OR (e.subject_type='run' AND EXISTS(SELECT 1 FROM agent_runs r WHERE r.id=e.subject_id AND r.task_id=$1::text::uuid))
 OR (e.subject_type='pull_request' AND EXISTS(SELECT 1 FROM pull_requests p WHERE p.id=e.subject_id AND p.task_id=$1::text::uuid)))
ORDER BY array_position($2::text[]::uuid[],e.id)
