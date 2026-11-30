SELECT (SELECT version FROM tasks WHERE id=$2::text::uuid) AS accepted_version,
       COALESCE(array_agg(e.id::text ORDER BY e.observed_at,e.id),ARRAY[]::text[]) AS ids,
       COALESCE(json_agg(json_build_object('id',e.id,'evidence_type',e.evidence_type,'origin',e.origin,
       'artifact_uri',e.artifact_uri,'content_sha256',e.content_sha256,
       'observed_at',to_char(e.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY e.observed_at,e.id),'[]')::text AS evidence
FROM evidence_records e
WHERE e.company_id=$1::text::uuid AND (
    (e.subject_type='task' AND e.subject_id=$2::text::uuid)
 OR (e.subject_type='run' AND EXISTS(SELECT 1 FROM agent_runs r WHERE r.id=e.subject_id AND r.task_id=$2::text::uuid))
 OR (e.subject_type='pull_request' AND EXISTS(SELECT 1 FROM pull_requests p WHERE p.id=e.subject_id AND p.task_id=$2::text::uuid)))
