WITH acceptance AS (
    SELECT r.*,t.project_id FROM task_acceptance_receipts r
    JOIN tasks t ON t.tenant_id=r.tenant_id AND t.id=r.task_id WHERE r.transition_id=$1::text::uuid
), cited AS (
    SELECT e.id,te.evidence_type,te.origin,te.artifact_uri,coalesce(te.content_sha256,e.content_sha256) AS content_sha256,
        coalesce(te.observed_at,e.observed_at) AS observed_at,true AS cited
    FROM task_transition_evidence te JOIN evidence_records e ON e.tenant_id=te.tenant_id AND e.id=te.evidence_id WHERE te.transition_id=$1::text::uuid
), evidence AS (
    SELECT * FROM cited UNION ALL
    SELECT e.id,e.evidence_type,e.origin,e.artifact_uri,e.content_sha256,e.observed_at,false
    FROM evidence_records e JOIN acceptance a ON a.company_id=e.company_id
    JOIN task_transitions tt ON tt.id=a.transition_id
    WHERE e.created_at<=tt.created_at AND NOT EXISTS(SELECT 1 FROM cited WHERE id=e.id) AND (
        (e.subject_type='task' AND e.subject_id=a.task_id)
        OR (e.subject_type='run' AND EXISTS(SELECT 1 FROM agent_runs ar WHERE ar.id=e.subject_id AND ar.task_id=a.task_id))
        OR (e.subject_type='pull_request' AND EXISTS(SELECT 1 FROM pull_requests p WHERE p.id=e.subject_id AND p.task_id=a.task_id)))
), assessments AS (
    SELECT ca.position,json_build_object('assessment',ca.assessment,'evidenceIds',ARRAY(
        SELECT e.evidence_id FROM task_acceptance_criterion_evidence e WHERE e.transition_id=ca.transition_id AND e.position=ca.position ORDER BY e.evidence_id
    )) AS assessment FROM task_acceptance_criterion_assessments ca WHERE ca.transition_id=$1::text::uuid
)
SELECT a.company_id::text,a.project_id::text,a.task_version,a.task_title,
    ARRAY(SELECT id::text FROM evidence ORDER BY date_trunc('milliseconds',observed_at),id) AS evidence,
    json_build_object('title',a.task_title,'acceptedAt',$2::text,'reason',a.reason,
        'decisionLink','/t/'||a.tenant_id::text||'/task/'||a.task_id::text||'#receipt-h',
        'receipt',json_build_object('transitionId',a.transition_id,'taskVersion',a.task_version),
        'description',nullif(a.task_description,''),'criteria',a.acceptance_criteria,'criteriaVersion',a.task_version,
        'assessed',(SELECT json_object_agg(position,assessment) FROM assessments),
        'evidence',(SELECT json_agg(json_build_object('id',id,'evidence_type',evidence_type,'origin',origin,'artifact_uri',artifact_uri,
            'content_sha256',content_sha256,'observed_at',to_char(observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
            ORDER BY date_trunc('milliseconds',observed_at),id) FROM evidence),
        'cited',ARRAY(SELECT id FROM cited),
        'rebuilt',json_build_object('failureId',$3::text,'rebuiltAt',$4::text,'omitted',$5::text[])
    )::text AS input FROM acceptance a
